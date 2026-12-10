/**
 * The gated read of one browse statement (design section 4, the gateSql field).
 *
 * The descriptor comes first, and the read takes its gate statement from `descriptor.gateSql`.
 * It runs the gate with the same actor values, then hands the read its customer ID, its
 * connection generation, and the read scope of the gate row. The scope is a required argument of
 * `run`, so a read cannot lose it. Both gate statements call `cc.entity_read_scope` (S1 design
 * 3.1 item 5 and 3.3, EC1).
 */
import type { EntityDescriptor } from './entity-descriptor';
import { FULL_ACCESS } from './entity-scope';
import type { ReadScope } from './entity-scope';

export interface ReadClient {
  query(
    text: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * The read scope of one gate row (S1 design 3.3). Coverage `all` answers the frozen
 * `FULL_ACCESS` object itself. Coverage `scoped` answers the member of S1 design 3.2, built from
 * the gate row and the actor. Any other answer rejects with a `TypeError` before the read runs,
 * so an unknown coverage never reaches `FULL_ACCESS`.
 */
function readScopeOf(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'readAction'>,
  reader: Record<string, unknown>,
  actor: readonly unknown[],
): ReadScope {
  const coverage = reader['coverage'];
  if (coverage === 'all') return FULL_ACCESS;
  if (coverage !== 'scoped')
    throw new TypeError('The read coverage is unknown.');
  const principalId = actor[0];
  const revision = Number(reader['scope_revision']);
  if (typeof principalId !== 'string')
    throw new TypeError('The scoped read needs a principal.');
  if (!Number.isInteger(revision) || revision < 1)
    throw new TypeError('The scoped read needs a revision.');
  return {
    coverage: 'scoped',
    principalId,
    actions: [descriptor.readAction],
    revision,
    coversDomain: reader['covers_domain'] === true,
  };
}

/** One gated read. It answers `empty` when the gate holds no row. */
export async function entityRead<C extends ReadClient, T>(
  descriptor: Pick<
    EntityDescriptor<unknown, unknown>,
    'gateSql' | 'readAction'
  >,
  client: C,
  actor: readonly unknown[],
  run: (
    client: C,
    customerId: string,
    connectionGeneration: number,
    scope: ReadScope,
  ) => Promise<T>,
  empty: T,
): Promise<T> {
  const reader = (await client.query(descriptor.gateSql, [...actor])).rows[0];
  const customerId = reader?.['customer_id'];
  if (typeof customerId !== 'string') return empty;
  return run(
    client,
    customerId,
    Number(reader['generation']),
    readScopeOf(descriptor, reader ?? {}, actor),
  );
}
