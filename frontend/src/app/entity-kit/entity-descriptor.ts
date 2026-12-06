/**
 * The browser descriptor (design section 4). One plain typed object per entity. Every kit
 * function takes it as its first argument, and every entity difference that the browser data
 * layer reads sits here.
 *
 * A kit module never names an entity route, field, or noun. The descriptor of the entity
 * supplies them, and the entity slice holds the value.
 */

/** The event fields that every stream frame of one entity holds. */
export interface EntityStreamEvent {
  /** The frame name: `entity-batch`, `job-finished`, `full-sync`, or a further frame. */
  readonly type: string;
  /**
   * The entity that the event belongs to. Absent on a frame that names no entity, such as the
   * device `job-finished`.
   */
  readonly entityType?: string;
}

/** The parse step of a contract schema that rejects an unreadable frame. */
export interface EntityFrameSchema<TEvent> {
  safeParse(
    value: unknown,
  ):
    | { readonly success: true; readonly data: TEvent }
    | { readonly success: false };
}

/** The parse step of a contract schema that throws on an unreadable body. */
export interface EntityRowsSchema<TRows> {
  parse(value: unknown): TRows;
}

/** The message nouns of one entity. The messages and the banner read them. */
export interface EntityNouns {
  /** One row: `device`. */
  readonly one: string;
  /** More than one row: `devices`. */
  readonly many: string;
}

/** One entity as the browser data layer reads it (design section 4). */
export interface EntityDescriptor<
  TRow,
  TEvent extends EntityStreamEvent = EntityStreamEvent,
> {
  /** The entity type of the stream frames, and the filter of the feed. */
  readonly type: string;
  /** The route prefix of every request. A store passes the rest of the path. */
  readonly route: string;
  /** The row field that holds the row ID. */
  readonly rowId: keyof TRow & string;
  /** The body field of a rows-by-ID request. */
  readonly byIdsField: string;
  /** The most IDs that one rows-by-ID request carries. */
  readonly byIdsLimit: number;
  /** The rows-by-ID answer schema. An unreadable body fails the read. */
  readonly rowsSchema: EntityRowsSchema<readonly TRow[]>;
  /** The stream frame schema of the entity. */
  readonly streamEventSchema: EntityFrameSchema<TEvent>;
  /** The stream frame names that the entity follows. */
  readonly events: readonly string[];
  /** The title of the stale banner. */
  readonly bannerTitle: string;
  /** The message nouns of the entity. */
  readonly nouns: EntityNouns;
  /** The name of the refresh action, such as `Refresh Devices`. */
  readonly refreshButton: string;
  /**
   * The record version of one row. The row refresh drops an answer older than the held record
   * when the descriptor holds it (R8). Absent when an answer replaces the held row.
   */
  readonly rowVersion?: (row: TRow) => number;
  /**
   * The entity replaces named row fields. The row refresh patches a held row when the
   * descriptor sets it (B4). Absent when the store never patches.
   */
  readonly rowPatch?: boolean;
}
