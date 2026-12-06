import { z } from 'zod';
import type { EntityDescriptor } from '../entity-descriptor';

/**
 * The test entity (D8). It has no table, route, page, or Google reader. Kit tests use it for
 * the options that neither real entity covers. Only spec files import this module.
 */

/** One row of the test entity. */
export interface TestEntityRow {
  itemId: string;
  label: string;
  revision: number;
}

export const testEntityRowsSchema = z
  .array(
    z.strictObject({
      itemId: z.string().min(1),
      label: z.string(),
      revision: z.number().int().min(0),
    }),
  )
  .max(50);

/** The stream frames of the test entity. It adds no frame of its own. */
export const testEntityEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('entity-batch'),
    entityType: z.string().min(1),
    ids: z.array(z.string().min(1)).max(1000),
    removedIds: z.array(z.string().min(1)).max(1000),
  }),
  z.strictObject({
    type: z.literal('job-finished'),
    entityType: z.string().min(1),
    failure: z.string().nullable(),
  }),
  z.strictObject({
    type: z.literal('full-sync'),
    entityType: z.string().min(1),
    sync: z.strictObject({ status: z.string().min(1) }),
  }),
]);

export type TestEntityEvent = z.infer<typeof testEntityEventSchema>;

/** The test entity as the browser data layer reads it. */
export const testEntityDescriptor: EntityDescriptor<
  TestEntityRow,
  TestEntityEvent
> = {
  type: 'item',
  route: '/api/items',
  rowId: 'itemId',
  byIdsField: 'itemIds',
  byIdsLimit: 50,
  rowsSchema: testEntityRowsSchema,
  streamEventSchema: testEntityEventSchema,
  events: ['entity-batch', 'job-finished', 'full-sync'],
  bannerTitle: 'Test observation is stale',
  nouns: { one: 'item', many: 'items' },
  refreshButton: 'Refresh Items',
};
