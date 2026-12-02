import {
  entityEventsChannel,
  entityKey,
  jobEventsChannel,
  queryGenerationKey,
} from '@campus/application-contracts';
import { z } from 'zod';
import { EntityCacheError, type EntityCache } from './entity-cache';
import type { PublicationElement } from './device-update';

/**
 * The publication element of one committed publish (write jobs design section 3.6), shared by the
 * batch runner (card B5b) and the batch reconcile (card B6c). A progress-only row stays for the
 * relay, and a Redis failure keeps the row for the relay too.
 */

const publicationShape = z
  .object({
    publicationId: z.number().int().positive(),
    jobId: z.uuid(),
    displayId: z.string().min(1),
    requestedBy: z.uuid(),
    revision: z.number().int().min(1),
    statusChanged: z.boolean(),
    deviceIds: z.array(z.string()).max(1000),
    removedIds: z.array(z.string()).max(1000),
    batch: z.number().int().min(0).nullable(),
    batchCount: z.number().int().min(1).nullable(),
  })
  .passthrough();

/** Parse the publication element of a publish answer. */
export function publicationOf(value: unknown): PublicationElement | null {
  if (value === null || value === undefined) return null;
  return publicationShape.parse(value) as PublicationElement;
}

/** The cache calls of one publication. */
export type PublicationCache = Pick<
  EntityCache,
  'remove' | 'increment' | 'publish'
>;

/** Complete the publication row of this customer, as the worker store does. */
export type CompletePublication = (
  publicationIds: number[],
) => Promise<unknown>;

/**
 * Handle one publication element after its commit. A progress-only row stays for the relay. A
 * Redis failure keeps the row for the relay too.
 */
export async function publishPublication(
  cache: PublicationCache,
  complete: CompletePublication,
  customer: string,
  element: PublicationElement | null,
): Promise<void> {
  if (element === null) return;
  const present = element.deviceIds;
  const removed = element.removedIds;
  const withDevices = present.length > 0 || removed.length > 0;
  if (!element.statusChanged && !withDevices) return;
  try {
    if (removed.length > 0)
      await cache.remove(
        removed.map((id) => entityKey('device', customer, id)),
      );
    if (withDevices) {
      await cache.increment(queryGenerationKey('device', customer));
      await cache.publish(
        entityEventsChannel(customer),
        JSON.stringify({
          type: 'entity-batch',
          jobId: element.jobId,
          entityType: 'device',
          batch: element.batch ?? 0,
          batchCount: element.batchCount,
          deviceIds: present,
          removedIds: removed,
        }),
      );
    }
    await cache.publish(
      jobEventsChannel(customer),
      JSON.stringify({
        type: 'job-changed',
        jobId: element.jobId,
        displayId: element.displayId,
        revision: element.revision,
        requestedBy: element.requestedBy,
      }),
    );
    await complete([element.publicationId]);
  } catch (error) {
    if (error instanceof EntityCacheError) return;
    throw error;
  }
}
