/**
 * The read scope of one request (design section 6, owner answer Q5).
 *
 * FULL_ACCESS adds no SQL text, no parameter, no cache key part, and no ID filter. OU slice S1
 * adds the scoped member here and to the five readers, and it changes no statement builder
 * signature (kit design rules 1 to 5).
 */
import type { Action } from '@campus/application-contracts';

/** The coverage entry of every asset action, in catalog order (S1 design :206, EC13). */
export interface ScopedReadScope {
  readonly coverage: 'scoped';
  /** The platform user whose scope paths the clause reads. */
  readonly principalId: string;
  /** The actions that hold coverage `scoped` (S1 design 3.2). */
  readonly actions: readonly Action[];
  /** The scope revision, a cache key part (N5). */
  readonly revision: number;
  /** Whether the scope covers the whole domain (kit gap 8). */
  readonly coversDomain: boolean;
}

/** The read scope of one request. */
export type ReadScope = { readonly coverage: 'all' } | ScopedReadScope;

export const FULL_ACCESS: ReadScope = Object.freeze({ coverage: 'all' });

/** The session values of one write test (S2 design 3.2 item 3): the principal and the entries. */
export interface ScopeSession {
  readonly principalId: string;
  readonly revision: number;
  /** The coverage of every action of the session identity. */
  readonly assetCoverage: readonly {
    readonly action: Action;
    readonly coverage: 'all' | 'scoped';
  }[];
}

/** Every statement builder calls this first, so a forgotten scope fails closed. */
export function requireScope(scope: ReadScope): ReadScope {
  if (typeof scope !== 'object' || scope === null)
    throw new TypeError('A read scope is required.');
  return scope;
}

/**
 * The scope clause on the descriptor's OrgUnit path, or null when the scope covers every
 * row. FULL_ACCESS adds no clause and no parameter (section 6, rule 4).
 *
 * The scoped clause is one `EXISTS` on `cc.access_scope_paths`. It pushes the principal ID
 * and the read action as entries of `values`, and the text names their positions (EC8). No
 * session value enters the text.
 */
export function scopeClause(
  descriptor: {
    readonly scopeColumn?: string;
    readonly readAction?: Action;
  },
  scope: ReadScope,
  values: unknown[],
): string | null {
  requireScope(scope);
  if (scope.coverage === 'all') return null;
  if (scope.coverage !== 'scoped')
    throw new TypeError('The read scope is unknown.');
  // A scoped read refuses before it pushes any value.
  if (!descriptor.scopeColumn)
    throw new TypeError('A scoped read needs a scope column.');
  if (!descriptor.readAction)
    throw new TypeError('A scoped read needs a read action.');
  if (!scope.actions.includes(descriptor.readAction))
    throw new TypeError('The read action is outside the scope.');
  values.push(scope.principalId);
  const principal = `$${values.length}`;
  values.push(descriptor.readAction);
  const action = `$${values.length}`;
  return `EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=${principal} AND s.action=${action} AND s.org_unit_path=${descriptor.scopeColumn})`;
}

/**
 * The SQL boolean test of one row path against the coverage of one required action (S2 design
 * 3.2 item 3). Coverage `all` answers TRUE, a missing entry answers FALSE, and coverage `scoped`
 * answers the clause of `scopeClause` for that action. No path test exists outside this clause.
 */
export function coverageTestClause(
  descriptor: { readonly scopeColumn?: string },
  session: ScopeSession,
  action: Action,
  values: unknown[],
): string {
  if (typeof session !== 'object' || session === null)
    throw new TypeError('A scope session is required.');
  if (
    typeof session.principalId !== 'string' ||
    session.principalId.length === 0
  )
    throw new TypeError('A scoped test needs a principal.');
  if (!Number.isInteger(session.revision) || session.revision < 1)
    throw new TypeError('A scoped test needs a revision.');
  const entry = session.assetCoverage.find((item) => item.action === action);
  if (!entry) return 'FALSE';
  if (entry.coverage === 'all') return 'TRUE';
  if (entry.coverage !== 'scoped')
    throw new TypeError('The coverage is unknown.');
  const clause = scopeClause(
    { scopeColumn: descriptor.scopeColumn, readAction: action },
    {
      coverage: 'scoped',
      principalId: session.principalId,
      actions: [action],
      revision: session.revision,
      coversDomain: false,
    },
    values,
  );
  return clause as string;
}

/**
 * The query cache key parts of the scope (N5). FULL_ACCESS adds no part. The scoped member
 * adds the principal, the revision, and each action, so two revisions never share an entry.
 */
export function scopeKeyParts(scope: ReadScope): string[] {
  requireScope(scope);
  if (scope.coverage === 'all') return [];
  if (scope.coverage !== 'scoped')
    throw new TypeError('The read scope is unknown.');
  return ['scope', scope.principalId, String(scope.revision), ...scope.actions];
}

/**
 * The row IDs that the scope lets through. FULL_ACCESS returns its input unchanged and reads
 * nothing. The scoped member runs one `inScope` read and answers the input IDs it returned, in
 * input order (kit gap 3).
 */
export function scopeIds<T>(
  scope: ReadScope,
  ids: readonly T[],
  inScope: (ids: readonly T[]) => Promise<readonly T[]>,
): Promise<readonly T[]> {
  requireScope(scope);
  if (scope.coverage === 'all') return Promise.resolve(ids);
  if (scope.coverage !== 'scoped')
    throw new TypeError('The read scope is unknown.');
  if (!ids.length) return Promise.resolve([]);
  const answer = inScope(ids);
  return answer.then((allowed) => {
    const held = new Set(allowed);
    return ids.filter((id) => held.has(id));
  });
}

/**
 * The sync state that the scope covers. FULL_ACCESS returns its input unchanged and reads
 * nothing. The scoped member answers the in-scope count of the sync (N7, E13).
 */
export function scopeSync<T>(
  scope: ReadScope,
  sync: T,
  count: (sync: T) => Promise<T>,
): Promise<T> {
  requireScope(scope);
  if (scope.coverage === 'all') return Promise.resolve(sync);
  if (scope.coverage !== 'scoped')
    throw new TypeError('The read scope is unknown.');
  if (sync === null || sync === undefined) return Promise.resolve(sync);
  return count(sync);
}

/** Whether the scope covers every domain, so a domain refresh needs no per-scope read. */
export function scopeCoversDomain(scope: ReadScope): boolean {
  requireScope(scope);
  if (scope.coverage === 'all') return true;
  if (scope.coverage !== 'scoped') return false;
  return scope.coversDomain === true;
}
