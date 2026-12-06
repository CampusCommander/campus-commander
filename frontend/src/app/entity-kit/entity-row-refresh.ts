import type { GridApi } from 'ag-grid-community';
import type { EntityDescriptor } from './entity-descriptor';

/** The grid calls that a held-row refresh uses. */
type RowApi<TRow> = Pick<GridApi<TRow>, 'forEachNode' | 'getRowNode'>;

/** Receives the refreshed records after they replace the held grid nodes. */
export type EntityRowApplied<TRow> = (rows: readonly TRow[]) => void;

/**
 * One named-field update of a held row. The row ID sits under the descriptor's `rowId` field,
 * so a caller keeps the field name of its own entity.
 */
export type EntityRowPatchUpdate<TRow> = Record<string, unknown> & {
  values: Partial<TRow>;
};

/**
 * The rows that the grid holds. A refresh signal updates them in place (D7). The descriptor
 * selects the two behaviors that the entity twins differ on: the record-version fence and the
 * named-field patch.
 */
export class EntityRowRefresh<TRow> {
  private api: RowApi<TRow> | null = null;
  /** Bumps when a grid attaches or detaches. An answer of the earlier grid never lands. */
  private attachment = 0;
  /** Receives every applied batch, so a local cache follows the rows. */
  private readonly listeners = new Set<EntityRowApplied<TRow>>();

  constructor(private readonly descriptor: EntityDescriptor<TRow>) {}

  attach(api: RowApi<TRow>): void {
    this.api = api;
    this.attachment++;
  }

  detach(api: RowApi<TRow>): void {
    if (this.api !== api) return;
    this.api = null;
    this.attachment++;
  }

  /** The attachment that a by-ids request belongs to. */
  current(): number {
    return this.attachment;
  }

  /** Listen for refreshed records. The grid's cached reads follow them. Returns an undo. */
  onApply(listener: EntityRowApplied<TRow>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** IDs of loaded rows that pass `test`. Group rows carry no row. */
  held(test: (row: TRow) => boolean = () => true): string[] {
    const ids: string[] = [];
    this.api?.forEachNode((node) => {
      if (!node.group && node.data && test(node.data))
        ids.push(String(node.data[this.descriptor.rowId]));
    });
    return ids;
  }

  /**
   * Replace the data of loaded rows.
   *
   * With the record-version fence, an answer older than the held record, or one for a grid
   * that left, changes nothing (R8). Only the rows that pass the fence reach the listeners,
   * so a local cache or a settlement never reads rejected evidence (R1-I).
   *
   * Without the fence, every held row takes the answer, and the listeners receive every
   * answered row, so a cached read follows the same observation.
   */
  apply(rows: readonly TRow[], attachment = this.attachment): void {
    const fence = this.descriptor.rowVersion;
    if (fence) {
      if (attachment !== this.attachment) return;
      const applied: TRow[] = [];
      for (const row of rows) {
        const node = this.api?.getRowNode(String(row[this.descriptor.rowId]));
        if (!node || node.group || !node.data) continue;
        if (fence(row) < fence(node.data)) continue;
        node.updateData(row);
        applied.push(row);
      }
      if (!applied.length) return;
      for (const listener of this.listeners) listener(applied);
      return;
    }
    for (const row of rows) {
      const node = this.api?.getRowNode(String(row[this.descriptor.rowId]));
      if (node && !node.group) node.updateData(row);
    }
    // A cached read reuses its first answer, so it needs the same observation.
    for (const listener of this.listeners) listener(rows);
  }

  /** Replace named fields of loaded rows with authoritative values (B4). */
  patch(updates: readonly EntityRowPatchUpdate<TRow>[]): void {
    if (!this.descriptor.rowPatch) return;
    const changed: TRow[] = [];
    for (const update of updates) {
      const node = this.api?.getRowNode(String(update[this.descriptor.rowId]));
      if (!node || node.group || !node.data) continue;
      const next: TRow = { ...node.data, ...update.values };
      node.updateData(next);
      changed.push(next);
    }
    if (changed.length)
      for (const listener of this.listeners) listener(changed);
  }
}
