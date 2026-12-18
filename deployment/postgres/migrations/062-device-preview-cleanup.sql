-- Jobs slice 5 removal B: the stored device previews, the old device write job table, and the
-- write overlays leave (design 4.6, section 8, and section 9, card t_d5e2c6bd).
-- Ruling 3: the two kept functions that read the dropped tables are rebuilt first, so the drop
-- finds no reader. Ruling 2: every dropped function leaves by its exact signature, then the
-- tables in foreign key order. No CASCADE: a dependency that blocks a drop is a missed reader.
-- `cc.write_capable`, `cc.open_device_preview`, `cc.begin_device_preview_confirm`, and
-- `cc.finish_device_preview_confirm` stay unchanged.

-- Ruling 3. The receipt of one accepted job. A CHG job holds one item per device (IMP-2 addendum
-- section 2.1), so `target_count` is its device count. `deviceCount` and `updateCount` read
-- `target_count` for every kind.
CREATE OR REPLACE FUNCTION cc.device_update_receipt(p_job uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('jobId',j.job_id,'displayId',j.display_id,'status','accepted',
    'deviceCount',j.target_count,
    'updateCount',j.target_count)
  FROM cc.jobs j
  WHERE j.job_id=p_job AND j.kind IN ('device-update','device-command','device-status',
    'device-import-apply');
$$;

-- Ruling 3. The device sync upsert. Without a write overlay no list observation is held back, so
-- each list branch writes the observed value as the released function did for a device without a
-- live overlay. The device row lock, every read rule, every stamp, and the answer stay.
CREATE OR REPLACE FUNCTION cc.upsert_devices(p_customer text,p_devices jsonb,p_synced_at timestamptz,
  p_observation text DEFAULT 'list') RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE written integer;
BEGIN
  IF jsonb_typeof(p_devices) IS DISTINCT FROM 'array' OR jsonb_array_length(p_devices)>1000 OR
    p_synced_at IS NULL OR p_observation NOT IN ('read','list') THEN
    RAISE EXCEPTION 'The device page is invalid.' USING ERRCODE='22023';
  END IF;
  -- S1 (B2c F1): a page device without a row checks the connection foreign key on insert, and that
  -- check takes the connection row FOR KEY SHARE. The lock comes here, after the input check and
  -- before every device row, as cc.stage_devices takes it, so a full-sync finish never forms a
  -- lock cycle with this call.
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- Every function that reads or changes an overlay locks the device rows first (section 5.8).
  -- The lock waits for a concurrent settlement. The upsert statement then takes a fresh snapshot
  -- and sees the overlay that the settlement committed (review F1).
  PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
      SELECT e.value->>'deviceId' FROM jsonb_array_elements(p_devices) e)
    ORDER BY d.device_id FOR UPDATE;
  WITH incoming AS (
    SELECT DISTINCT ON (e.value->>'deviceId') e.value->>'deviceId' AS device_id,e.value AS row_value
    FROM jsonb_array_elements(p_devices) WITH ORDINALITY e(value,position)
    ORDER BY e.value->>'deviceId',e.position DESC
  ), upserted AS (
    INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,last_contact,
      auto_update_through,annotated_location,annotated_user,notes,status,last_entity_sync,
      annotated_location_observed_at,
      asset_tag_observed_at,annotated_user_observed_at,notes_observed_at,org_unit_path_observed_at,
      status_observed_at)
    SELECT p_customer,i.device_id,i.row_value->>'serialNumber',i.row_value->>'model',i.row_value->>'assetTag',
      i.row_value->>'orgUnitPath',(i.row_value->>'lastContact')::timestamptz,
      (i.row_value->>'autoUpdateThrough')::date,i.row_value->>'annotatedLocation',
      i.row_value->>'annotatedUser',i.row_value->>'notes',i.row_value->>'status',p_synced_at,
      -- A read observation stamps every field that it observes (section 5.8 rule 2).
      CASE WHEN p_observation='read' THEN p_synced_at END,
      CASE WHEN p_observation='read' THEN p_synced_at END,
      CASE WHEN p_observation='read' THEN p_synced_at END,
      CASE WHEN p_observation='read' THEN p_synced_at END,
      CASE WHEN p_observation='read' THEN p_synced_at END,
      CASE WHEN p_observation='read' THEN p_synced_at END
    FROM incoming i
    ON CONFLICT(customer_id,device_id) DO UPDATE SET
      serial_number=CASE WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync THEN EXCLUDED.serial_number
        ELSE cc.devices.serial_number END,
      model=CASE WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync THEN EXCLUDED.model
        ELSE cc.devices.model END,
      asset_tag=CASE
        WHEN p_observation='read' AND (cc.devices.asset_tag_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.asset_tag_observed_at) THEN EXCLUDED.asset_tag
        WHEN p_observation='list' THEN EXCLUDED.asset_tag
        ELSE cc.devices.asset_tag END,
      asset_tag_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.asset_tag_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.asset_tag_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.asset_tag_observed_at END,
      org_unit_path=CASE
        WHEN p_observation='read' AND (cc.devices.org_unit_path_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.org_unit_path_observed_at) THEN EXCLUDED.org_unit_path
        WHEN p_observation='list' THEN EXCLUDED.org_unit_path
        ELSE cc.devices.org_unit_path END,
      org_unit_path_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.org_unit_path_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.org_unit_path_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.org_unit_path_observed_at END,
      last_contact=CASE WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync THEN EXCLUDED.last_contact
        ELSE cc.devices.last_contact END,
      -- A support date follows the newest observation, whether a full list or a by-id read, and a
      -- page that omits the key clears it. A device write carries no support date, so it keeps the
      -- stored day, and so does an older observation (design section 7.1, review R1).
      auto_update_through=CASE
        WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync THEN EXCLUDED.auto_update_through
        ELSE cc.devices.auto_update_through END,
      notes=CASE
        WHEN p_observation='read' AND (cc.devices.notes_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.notes_observed_at) THEN EXCLUDED.notes
        WHEN p_observation='list' THEN EXCLUDED.notes
        ELSE cc.devices.notes END,
      notes_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.notes_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.notes_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.notes_observed_at END,
      status=CASE
        WHEN p_observation='read' AND (cc.devices.status_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.status_observed_at) THEN EXCLUDED.status
        WHEN p_observation='list' THEN EXCLUDED.status
        ELSE cc.devices.status END,
      last_entity_sync=CASE WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.last_entity_sync END,
      -- A presence observation clears a removal only when it is newer than that removal. An older
      -- refresh answer that lands after a newer absence leaves the removal in place.
      removed_at=CASE WHEN cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync AND
        (cc.devices.removed_at IS NULL OR cc.devices.removed_at<EXCLUDED.last_entity_sync) THEN NULL
        ELSE cc.devices.removed_at END,
      status_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.status_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.status_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.status_observed_at END,
      annotated_location=CASE
        WHEN p_observation='read' AND (cc.devices.annotated_location_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.annotated_location_observed_at) THEN EXCLUDED.annotated_location
        WHEN p_observation='list' THEN EXCLUDED.annotated_location
        ELSE cc.devices.annotated_location END,
      annotated_location_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.annotated_location_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.annotated_location_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.annotated_location_observed_at END,
      annotated_user=CASE
        WHEN p_observation='read' AND (cc.devices.annotated_user_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.annotated_user_observed_at) THEN EXCLUDED.annotated_user
        WHEN p_observation='list' THEN EXCLUDED.annotated_user
        ELSE cc.devices.annotated_user END,
      annotated_user_observed_at=CASE
        WHEN p_observation='read' AND (cc.devices.annotated_user_observed_at IS NULL OR
          EXCLUDED.last_entity_sync>cc.devices.annotated_user_observed_at) THEN EXCLUDED.last_entity_sync
        ELSE cc.devices.annotated_user_observed_at END
    WHERE cc.devices.last_entity_sync<=EXCLUDED.last_entity_sync OR (p_observation='read' AND
      ((cc.devices.annotated_location_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.annotated_location_observed_at) OR
       (cc.devices.asset_tag_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.asset_tag_observed_at) OR
       (cc.devices.annotated_user_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.annotated_user_observed_at) OR
       (cc.devices.notes_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.notes_observed_at) OR
       (cc.devices.org_unit_path_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.org_unit_path_observed_at) OR
       (cc.devices.status_observed_at IS NULL OR
        EXCLUDED.last_entity_sync>cc.devices.status_observed_at)))
    RETURNING cc.devices.device_id AS device_id,
      cc.devices.annotated_location AS annotated_location_value,cc.devices.annotated_user AS annotated_user_value,
      cc.devices.notes AS notes_value,cc.devices.org_unit_path AS org_unit_path_value,
      cc.devices.status AS status_value,cc.devices.asset_tag AS asset_tag_value,
      (p_observation='read' AND cc.devices.annotated_location_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS annotated_location_moved,
      (p_observation='read' AND cc.devices.asset_tag_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS asset_tag_moved,
      (p_observation='read' AND cc.devices.annotated_user_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS annotated_user_moved,
      (p_observation='read' AND cc.devices.notes_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS notes_moved,
      (p_observation='read' AND cc.devices.org_unit_path_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS org_unit_path_moved,
      (p_observation='read' AND cc.devices.status_observed_at IS NOT DISTINCT FROM p_synced_at)
        AS status_moved
  )
  SELECT count(*) INTO written FROM upserted;
  RETURN written;
END;
$$;

-- Ruling 1. The seven preview and stop-reason functions of 017, and the two functions of the old
-- write pipeline. Every name has one overload at the released head.
DROP FUNCTION cc.create_device_update_preview(uuid,integer,text,integer,text,jsonb,text,jsonb,integer,text);
DROP FUNCTION cc.open_device_update_preview(uuid,integer,text,integer,text,jsonb,integer,text);
DROP FUNCTION cc.add_device_update_preview_targets(uuid,integer,text,uuid,jsonb);
DROP FUNCTION cc.seal_device_update_preview(uuid,integer,text,uuid,text);
DROP FUNCTION cc.read_device_update_preview_manifest_page(uuid,integer,text,uuid,integer);
DROP FUNCTION cc.read_device_update_preview_manifest(uuid,integer,text,uuid);
DROP FUNCTION cc.device_update_stop_reason(text,uuid,integer,integer,text);
DROP FUNCTION cc.link_device_write_job(uuid,uuid);
DROP FUNCTION cc.purge_jobs(text,integer);

-- Ruling 1 and 2. The six tables in foreign key order: target fields, preview targets, changes,
-- update jobs, previews, and overlays.
DROP TABLE cc.device_update_target_fields;
DROP TABLE cc.device_update_preview_targets;
DROP TABLE cc.device_update_changes;
DROP TABLE cc.device_update_jobs;
DROP TABLE cc.device_update_previews;
DROP TABLE cc.device_write_overlays;