/**
 * The read scope of one request (design section 6, owner answer Q5).
 *
 * Today FULL_ACCESS is the only value, and every reader adds nothing. OU slice S1 adds the
 * scoped form here. It changes the two producers and the five readers, and it changes no
 * statement builder signature.
 */

/** The read scope of one request. OU slice S1 adds the scoped form. */
export interface ReadScope {
  readonly coverage: 'all';
}
export const FULL_ACCESS: ReadScope = Object.freeze({ coverage: 'all' });

/** Every statement builder calls this first, so a forgotten scope fails closed. */
export function requireScope(scope: ReadScope): ReadScope {
  if (typeof scope !== 'object' || scope === null)
    throw new TypeError('A read scope is required.');
  return scope;
}

/**
 * The scope clause on the descriptor's OrgUnit path, or null when the scope covers every
 * row. FULL_ACCESS adds no clause and no parameter (section 6, rule 4). S1 adds the scoped
 * form and its values here.
 */
export function scopeClause(
  descriptor: { readonly scopeColumn?: string },
  scope: ReadScope,
): string | null {
  requireScope(scope);
  if (scope.coverage === 'all') return null;
  if (!descriptor.scopeColumn)
    throw new TypeError('A scoped read needs a scope column.');
  throw new TypeError('The scoped form arrives with OU slice S1.');
}

/** The query cache key parts of the scope. FULL_ACCESS adds no part (section 6, rule 4). */
export function scopeKeyParts(scope: ReadScope): string[] {
  requireScope(scope);
  return [];
}

/** The row IDs that the scope lets through. FULL_ACCESS returns its input unchanged. */
export function scopeIds<T>(scope: ReadScope, ids: readonly T[]): readonly T[] {
  requireScope(scope);
  return ids;
}

/** The sync state that the scope covers. FULL_ACCESS returns its input unchanged. */
export function scopeSync<T>(scope: ReadScope, sync: T): T {
  requireScope(scope);
  return sync;
}

/** Whether the scope covers every domain, so a domain refresh needs no per-scope read. */
export function scopeCoversDomain(scope: ReadScope): boolean {
  requireScope(scope);
  return scope.coverage === 'all';
}
