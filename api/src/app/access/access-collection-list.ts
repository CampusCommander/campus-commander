import * as z from 'zod';

/**
 * GET /api/access/collections, the list read of S1-B5 in its original order: by name without
 * letter case, then by ID. The statement count of the read stays fixed (S1-B5 Scope item 4).
 */
export const ACCESS_COLLECTIONS_SQL = `SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'collectionId',c.collection_id,'name',c.name,
    'entryCount',(SELECT count(*)::int FROM cc.org_unit_collection_entries e
      WHERE e.collection_id=c.collection_id),
    'missingCount',(SELECT count(*)::int FROM cc.org_unit_collection_entries e
      WHERE e.collection_id=c.collection_id AND NOT EXISTS(SELECT 1 FROM cc.org_units u
        WHERE u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id AND u.removed_at IS NULL)),
    'assignmentCount',(SELECT count(*)::int FROM cc.access_assignments a
      WHERE a.collection_id=c.collection_id AND a.deleted_at IS NULL),
    'revision',c.revision) ORDER BY lower(c.name),c.collection_id),'[]'::jsonb) AS items
  FROM cc.org_unit_collections c WHERE c.deleted_at IS NULL`;

/**
 * The entry paths and the device count of every collection, in one statement (S1-B5a Scope
 * items 2, 3, and 4).
 *
 * `paths` is one element per entry: the current path of a present unit, else the entry's last
 * known path, in code-point order, then by unit ID.
 *
 * `device_count` counts the live devices of cc.devices that hold the collection customer and sit
 * at the exact current path of a covered unit. A covered unit is a present entry unit, and the
 * descendants through parent_org_unit_id of a present entry with Include descendants. This is the
 * unit set that cc.recompute_access_scope writes (039:315-330), so a missing entry covers nothing
 * and a path that no unit holds is never counted (EC8: exact, no letter case fold).
 *
 * An entry inside another entry of the same collection with Include descendants adds nothing.
 * The kept entries then cover disjoint units, so each device counts once per collection. The
 * ancestors and the subtrees run once for the distinct entry units of the whole read, so the
 * answer costs one statement for any number of collections, entries, units, or devices.
 */
export const ACCESS_COLLECTION_DETAILS_SQL = `WITH RECURSIVE
  present AS (
    SELECT e.collection_id,c.customer_id,e.org_unit_id,u.org_unit_path,e.include_descendants
    FROM cc.org_unit_collection_entries e
    JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id AND c.deleted_at IS NULL
    JOIN cc.org_units u ON u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id
      AND u.removed_at IS NULL
  ),
  ancestry AS (
    SELECT d.customer_id,d.org_unit_id AS unit_id,u.parent_org_unit_id AS ancestor_id
    FROM (SELECT DISTINCT customer_id,org_unit_id FROM present) d
    JOIN cc.org_units u ON u.customer_id=d.customer_id AND u.org_unit_id=d.org_unit_id
    WHERE u.parent_org_unit_id IS NOT NULL AND u.removed_at IS NULL
    UNION
    SELECT a.customer_id,a.unit_id,u.parent_org_unit_id
    FROM ancestry a
    JOIN cc.org_units u ON u.customer_id=a.customer_id AND u.org_unit_id=a.ancestor_id
      AND u.removed_at IS NULL
    WHERE u.parent_org_unit_id IS NOT NULL
  ),
  inside AS (
    SELECT DISTINCT x.collection_id,x.org_unit_id
    FROM present x
    JOIN ancestry a ON a.customer_id=x.customer_id AND a.unit_id=x.org_unit_id
    JOIN present parent ON parent.collection_id=x.collection_id AND
      parent.org_unit_id=a.ancestor_id AND parent.include_descendants
  ),
  kept AS (
    SELECT x.collection_id,x.customer_id,x.org_unit_id,x.org_unit_path,x.include_descendants
    FROM present x
    LEFT JOIN inside i ON i.collection_id=x.collection_id AND i.org_unit_id=x.org_unit_id
    WHERE i.org_unit_id IS NULL
  ),
  subtree AS (
    SELECT k.customer_id,k.org_unit_id AS top_id,k.org_unit_id AS unit_id
    FROM kept k WHERE k.include_descendants
    UNION
    SELECT s.customer_id,s.top_id,child.org_unit_id
    FROM subtree s
    JOIN cc.org_units child ON child.customer_id=s.customer_id AND
      child.parent_org_unit_id=s.unit_id AND child.removed_at IS NULL
  ),
  unit_devices AS (
    SELECT u.customer_id,u.org_unit_id,count(*)::int AS devices
    FROM cc.org_units u
    JOIN cc.devices d ON d.customer_id=u.customer_id AND d.org_unit_path=u.org_unit_path
    WHERE u.removed_at IS NULL AND d.removed_at IS NULL
    GROUP BY u.customer_id,u.org_unit_id
  ),
  subtree_devices AS (
    SELECT s.customer_id,s.top_id,sum(COALESCE(d.devices,0))::int AS devices
    FROM subtree s
    LEFT JOIN unit_devices d ON d.customer_id=s.customer_id AND d.org_unit_id=s.unit_id
    GROUP BY s.customer_id,s.top_id
  ),
  collection_devices AS (
    SELECT k.collection_id,
      sum(CASE WHEN k.include_descendants THEN COALESCE(sd.devices,0)
        ELSE COALESCE(ud.devices,0) END)::int AS device_count
    FROM kept k
    LEFT JOIN unit_devices ud ON ud.customer_id=k.customer_id AND
      ud.org_unit_id=k.org_unit_id
    LEFT JOIN subtree_devices sd ON sd.customer_id=k.customer_id AND
      sd.top_id=k.org_unit_id
    GROUP BY k.collection_id
  ),
  collection_paths AS (
    SELECT e.collection_id,
      array_agg(COALESCE(u.org_unit_path,e.last_known_path)
        ORDER BY COALESCE(u.org_unit_path,e.last_known_path) COLLATE "C",
          e.org_unit_id COLLATE "C")
        FILTER (WHERE COALESCE(u.org_unit_path,e.last_known_path) IS NOT NULL) AS paths
    FROM cc.org_unit_collection_entries e
    JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id AND c.deleted_at IS NULL
    LEFT JOIN cc.org_units u ON u.customer_id=c.customer_id AND
      u.org_unit_id=e.org_unit_id AND u.removed_at IS NULL
    GROUP BY e.collection_id
  )
  SELECT c.collection_id,COALESCE(p.paths,'{}'::text[]) AS paths,
    COALESCE(d.device_count,0) AS device_count
  FROM cc.org_unit_collections c
  LEFT JOIN collection_paths p ON p.collection_id=c.collection_id
  LEFT JOIN collection_devices d ON d.collection_id=c.collection_id
  WHERE c.deleted_at IS NULL`;

/** The S1-B5 list answer before the two keys of this card merge in. */
export const collectionListBaseRowSchema = z.object({
  items: z.array(z.object({ collectionId: z.uuid() }).passthrough()),
});

/** One detail row of the second statement. The final list parse bounds both values. */
export const collectionDetailsRowSchema = z.object({
  collection_id: z.uuid(),
  paths: z.array(z.string()),
  device_count: z.number().int().nonnegative(),
});
export type CollectionDetailsRow = z.infer<typeof collectionDetailsRowSchema>;
