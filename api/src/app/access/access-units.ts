import * as z from 'zod';
import { accessOrgUnitSchema } from '@campus/application-contracts';

/** One unit row of the access reads (OU design :272). */
export type AccessOrgUnit = z.infer<typeof accessOrgUnitSchema>;

/**
 * The units of one customer, by path (scope item 3). The runtime role reads cc.org_units
 * (S1-B1 grant block). One statement answers the whole list, whatever the unit count.
 */
export const ACCESS_UNITS_SQL = `SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'orgUnitId',u.org_unit_id,'orgUnitPath',u.org_unit_path,'name',u.name,
    'parentOrgUnitId',u.parent_org_unit_id) ORDER BY u.org_unit_path),'[]'::jsonb) AS units
  FROM cc.org_units u WHERE u.customer_id=$1 AND u.removed_at IS NULL`;

const unitListSchema = z.array(accessOrgUnitSchema).max(10000);

/** Parse the unit answer of {@link ACCESS_UNITS_SQL}. */
export function parseAccessUnits(value: unknown): AccessOrgUnit[] {
  return unitListSchema.parse(value);
}

/** The connection row of `cc.access_connection` (scope item 5). */
export const accessConnectionSchema = z.strictObject({
  customerId: z.string().min(1),
  generation: z.number().int().positive(),
  active: z.boolean(),
});
export type AccessConnection = z.infer<typeof accessConnectionSchema>;

/** The one statement of the connection read. The action is bound, never built into the text. */
export const ACCESS_CONNECTION_SQL =
  'SELECT cc.access_connection($1,$2,$3) AS result';

/** Parse the connection answer. Null means that no connection exists. */
export function parseAccessConnection(value: unknown): AccessConnection | null {
  if (value === null || value === undefined) return null;
  return accessConnectionSchema.parse(value);
}
