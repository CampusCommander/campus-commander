import type { EntityDescriptor } from './entity-descriptor';
import type { EntityRowRefresh } from './entity-row-refresh';

/** The session that sends a request. `AuthStore` implements it. */
export interface EntityRequestSession {
  request(path: string, body?: unknown): Promise<Response>;
}

/** What one request needs from the store that sends it. */
export interface EntityRequestInput {
  /** The signed-in session. */
  readonly auth: EntityRequestSession;
  /** Records whether the person is online. */
  readonly offline: (offline: boolean) => void;
  /** True while the answer still belongs to the caller. Absent when every answer lands. */
  readonly owns?: () => boolean;
}

/**
 * One request of an entity store (N11). The path is the descriptor's route plus the caller's
 * rest of the path. A failed send reports the offline state and answers null, as the store
 * `call` methods do.
 *
 * OU slice S1 adds the single repeat of a 409 `access-reloaded` answer here.
 */
export async function entityRequest<TRow>(
  descriptor: EntityDescriptor<TRow>,
  input: EntityRequestInput,
  path: string,
  body?: unknown,
): Promise<Response | null> {
  const owns = input.owns ?? (() => true);
  try {
    const response = await input.auth.request(
      `${descriptor.route}${path}`,
      body,
    );
    if (owns()) input.offline(false);
    return response;
  } catch {
    if (owns()) input.offline(true);
    return null;
  }
}

/**
 * The rest of a path that the caller built from the descriptor route itself. The selection
 * providers of both entities hold the full route until card EK-F2 moves them to the kit.
 */
export function relativeToRoute<TRow>(
  descriptor: EntityDescriptor<TRow>,
  path: string,
): string {
  if (path === descriptor.route) return '';
  return path.startsWith(`${descriptor.route}/`)
    ? path.slice(descriptor.route.length)
    : path;
}

/** What the held-row read needs from the store that asks for it. */
export interface EntityHeldRowsInput<TRow> {
  /** Sends one request. The path is relative to the descriptor route. */
  readonly request: (path: string, body?: unknown) => Promise<Response | null>;
  /** The rows that the grid holds. */
  readonly rows: EntityRowRefresh<TRow>;
  /** The changed row IDs, or every held row. */
  readonly ids: readonly string[] | 'all';
  /** True while the answer still belongs to the caller. */
  readonly current: () => boolean;
}

/**
 * Read the held rows that `ids` names, or every held row, back from the API (D7, D12, K26).
 * The request carries at most `byIdsLimit` IDs under the descriptor's body field. The answer
 * applies to the grid that asked, so a replacement grid ignores it.
 */
export async function refreshHeldRows<TRow>(
  descriptor: EntityDescriptor<TRow>,
  input: EntityHeldRowsInput<TRow>,
): Promise<void> {
  const wanted = input.ids === 'all' ? null : new Set(input.ids);
  const held = input.rows.held((row) =>
    wanted === null ? true : wanted.has(String(row[descriptor.rowId])),
  );
  if (!held.length) return;
  // An answer belongs to the grid that asked. A replacement grid ignores it.
  const attachment = input.rows.current();
  for (let start = 0; start < held.length; start += descriptor.byIdsLimit) {
    const response = await input.request('/by-ids', {
      [descriptor.byIdsField]: held.slice(start, start + descriptor.byIdsLimit),
    });
    if (!input.current() || !response?.ok) return;
    const rows = descriptor.rowsSchema.parse((await response.json()).rows);
    if (!input.current()) return;
    input.rows.apply(rows, attachment);
  }
}
