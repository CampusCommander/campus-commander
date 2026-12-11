import type { JobEventSource, StreamOpenReason } from '../jobs/job-stream';
import type {
  LiveFeedHandlers,
  LiveFeedSubscription,
} from '../jobs/live-feeds';
import type { EntityDescriptor, EntityStreamEvent } from './entity-descriptor';

/** The tab's one connection. `LiveFeeds` implements it. */
export interface EntityFeedSource {
  subscribe(url: string, subscriber: LiveFeedHandlers): LiveFeedSubscription;
}

/** What the feed needs from the store that follows it. */
export interface EntityFeedInput<TEvent extends EntityStreamEvent> {
  /** The tab's one connection. The last store to leave closes it. */
  readonly feeds: EntityFeedSource;
  /** Opens a connection for this store. The store keeps its EventSource factory. */
  readonly open: () => JobEventSource;
  /** Every open, with the flag of a connection that replaced an earlier one (N10). */
  readonly opened: (replaced: boolean, reason?: StreamOpenReason) => void;
  /** One event of this entity, parsed with the descriptor schema. */
  readonly event: (event: TEvent) => void;
  /**
   * One frame of an event name, before the descriptor parses it. A store that holds frames
   * during a status read supplies it, and passes each frame to `receive` when it lets go.
   */
  readonly frame?: (data: string) => void;
  /** Every close or lost connection. */
  readonly closed?: () => void;
}

/**
 * One store's place on the tab's shared stream (`GET /api/events`).
 *
 * The feed follows the descriptor's frame names, parses each frame with the descriptor schema,
 * and drops every event that names another entity type. An event without `entityType`, such as
 * the device `job-finished`, passes to the schema as before. The store keeps its reaction to
 * each event and its decision on each open (N10).
 */
export class EntityFeed<
  TRow,
  TEvent extends EntityStreamEvent = EntityStreamEvent,
> {
  private subscription: LiveFeedSubscription | null = null;
  /**
   * The subscription whose callbacks may reach the store. A later follow, or a close,
   * retires the handler object of the subscription it replaced.
   */
  private generation = 0;

  constructor(
    private readonly descriptor: EntityDescriptor<TRow, TEvent>,
    private readonly input: EntityFeedInput<TEvent>,
  ) {}

  /** Joins the tab's connection. A store that already follows keeps its connection. */
  follow(): void {
    if (this.subscription) return;
    const generation = ++this.generation;
    this.subscription = this.input.feeds.subscribe(
      '/api/events',
      this.handlersFor(generation),
    );
  }

  /** Leaves the connection. The tab keeps it for every other store. */
  close(): void {
    this.generation += 1;
    this.subscription?.close();
    this.subscription = null;
  }

  /**
   * The handlers of one subscription. A callback of a retired subscription reaches no store
   * handler, so an event, open, or close of an earlier person cannot land on the current one.
   */
  private handlersFor(generation: number): LiveFeedHandlers {
    const current = () => generation === this.generation;
    return {
      open: () => this.input.open(),
      events: this.descriptor.events,
      opened: (replaced, reason) => {
        if (current()) this.input.opened(replaced, reason);
      },
      changed: (data) => {
        if (!current()) return;
        if (this.input.frame) this.input.frame(data);
        else this.receive(data);
      },
      closed: () => {
        if (current()) this.input.closed?.();
      },
    };
  }

  /** Replaces the connection, as a new person needs a new session cookie. */
  restart(): void {
    this.subscription?.restart();
  }

  /** Opens a connection that a close left closed. */
  resume(): void {
    this.subscription?.resume();
  }

  /** This store follows the tab's connection. */
  get following(): boolean {
    return this.subscription !== null;
  }

  /** A connection exists. */
  get active(): boolean {
    return this.subscription?.active ?? false;
  }

  /** One frame of a followed event name: parse it and report the event of this entity. */
  receive(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!this.belongsToEntity(parsed)) return;
    const result = this.descriptor.streamEventSchema.safeParse(parsed);
    if (!result.success) return;
    this.input.event(result.data);
  }

  /** False for an event that names another entity type. An unnamed event belongs here. */
  private belongsToEntity(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const type = (value as { entityType?: unknown }).entityType;
    return typeof type !== 'string' || type === this.descriptor.type;
  }
}
