/**
 * The gated read of one browse statement (design section 4, the gateSql field).
 *
 * It runs the entity gate with the same actor values, then hands the read its customer ID,
 * its connection generation, and FULL_ACCESS. The scope is a required argument of `run`, so
 * a read cannot lose it. Card EK-B4 replaces both gate statements.
 */
import { FULL_ACCESS } from './entity-scope';
import type { ReadScope } from './entity-scope';

export interface ReadClient {
  query(
    text: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** One gated read. It answers `empty` when the gate holds no row. */
export async function entityRead<C extends ReadClient, T>(
  client: C,
  gateSql: string,
  actor: readonly unknown[],
  run: (
    client: C,
    customerId: string,
    connectionGeneration: number,
    scope: ReadScope,
  ) => Promise<T>,
  empty: T,
): Promise<T> {
  const reader = (await client.query(gateSql, [...actor])).rows[0];
  const customerId = reader?.['customer_id'];
  return typeof customerId === 'string'
    ? run(client, customerId, Number(reader['generation']), FULL_ACCESS)
    : empty;
}
