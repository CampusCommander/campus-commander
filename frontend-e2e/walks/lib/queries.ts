/**
 * The application counts of the walk.
 *
 * A filter, a group, or a selection compares the page with the count of the same query sent
 * through the application. The walk thus reads every expected count at run time.
 */
import type { Page } from '@playwright/test';
import { appPost } from './session';

/** One predicate of a devices or users query, as the application reads it. */
export type QueryPredicate = Record<string, unknown>;

/** Read the matching count of one devices query. */
export async function countDevices(
  page: Page,
  predicates: QueryPredicate[],
): Promise<number> {
  const answer = await appPost(page, '/api/devices/query', {
    predicates,
    limit: 1,
  });
  if (answer.status !== 200)
    throw new Error(`POST /api/devices/query answered ${answer.status}.`);
  const body = answer.body as { page?: { matching?: number } };
  const matching = body.page?.matching;
  if (typeof matching !== 'number')
    throw new Error('POST /api/devices/query answered no matching count.');
  return matching;
}

/** Read the matching count of one users query. */
export async function countUsers(
  page: Page,
  predicates: QueryPredicate[],
): Promise<number> {
  const answer = await appPost(page, '/api/users/query', {
    predicates,
    limit: 1,
  });
  if (answer.status !== 200)
    throw new Error(`POST /api/users/query answered ${answer.status}.`);
  const body = answer.body as { page?: { matching?: number } };
  const matching = body.page?.matching;
  if (typeof matching !== 'number')
    throw new Error('POST /api/users/query answered no matching count.');
  return matching;
}
