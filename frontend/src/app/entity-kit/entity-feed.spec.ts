import { describe, expect, it, vi } from 'vitest';
import type { JobEventSource } from '../jobs/job-stream';
import type {
  LiveFeedHandlers,
  LiveFeedSubscription,
} from '../jobs/live-feeds';
import { EntityFeed, type EntityFeedSource } from './entity-feed';
import {
  testEntityDescriptor,
  type TestEntityEvent,
} from './testing/test-entity';

/** A tab connection that keeps the handlers of the one subscriber that joined it. */
const connectionOf = () => {
  let handlers: LiveFeedHandlers | null = null;
  let url = '';
  const subscription = {
    active: true,
    close: vi.fn(),
    restart: vi.fn(),
    resume: vi.fn(),
  } as unknown as LiveFeedSubscription;
  const feeds: EntityFeedSource = {
    subscribe: (nextUrl, next) => {
      url = nextUrl;
      handlers = next;
      return subscription;
    },
  };
  return {
    feeds,
    subscription,
    url: () => url,
    handlers: (): LiveFeedHandlers => {
      if (!handlers) throw new Error('the feed did not subscribe');
      return handlers;
    },
  };
};

/** One feed over the test entity and its recorded events. */
const feedOf = (source = connectionOf()) => {
  const events: TestEntityEvent[] = [];
  const opened: boolean[] = [];
  const closed = vi.fn();
  const feed = new EntityFeed(testEntityDescriptor, {
    feeds: { subscribe: source.feeds.subscribe },
    open: () => ({}) as JobEventSource,
    opened: (replaced) => opened.push(replaced),
    event: (event) => events.push(event),
    closed,
  });
  return { feed, source, events, opened, closed };
};

const batch = (entityType: string) => ({
  type: 'entity-batch',
  entityType,
  ids: ['a'],
  removedIds: [],
});

describe('the feed of one entity', () => {
  it('follows the one connection with the event names of the descriptor', () => {
    const { feed, source } = feedOf();

    feed.follow();

    expect(source.url()).toBe('/api/events');
    expect(source.handlers().events).toEqual([
      'entity-batch',
      'job-finished',
      'full-sync',
    ]);
    expect(feed.following).toBe(true);
  });

  it('joins the connection once', () => {
    const subscribe = vi.fn(connectionOf().feeds.subscribe);
    const source = connectionOf();
    const { feed } = feedOf({ ...source, feeds: { subscribe } });

    feed.follow();
    feed.follow();

    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('passes the batch of its own entity', () => {
    const { feed, source, events } = feedOf();

    feed.follow();
    source.handlers().changed(JSON.stringify(batch('item')));

    expect(events).toEqual([batch('item')]);
  });

  it('drops the batch of another entity', () => {
    const { feed, source, events } = feedOf();

    feed.follow();
    source.handlers().changed(JSON.stringify(batch('device')));

    expect(events).toEqual([]);
  });

  it('passes the full sync of its own entity and drops another one', () => {
    const { feed, source, events } = feedOf();

    feed.follow();
    source.handlers().changed(
      JSON.stringify({
        type: 'full-sync',
        entityType: 'device',
        sync: { status: 'running' },
      }),
    );
    source.handlers().changed(
      JSON.stringify({
        type: 'full-sync',
        entityType: 'item',
        sync: { status: 'running' },
      }),
    );

    expect(events).toEqual([
      { type: 'full-sync', entityType: 'item', sync: { status: 'running' } },
    ]);
  });

  it('drops a frame that no schema reads', () => {
    const { feed, source, events } = feedOf();

    feed.follow();
    source.handlers().changed('not json');
    source
      .handlers()
      .changed(JSON.stringify({ type: 'entity-batch', entityType: 'item' }));

    expect(events).toEqual([]);
  });

  it('passes an event that names no entity to the schema', () => {
    const loose = {
      ...testEntityDescriptor,
      streamEventSchema: {
        safeParse: (value: unknown) => ({
          success: true as const,
          data: value as TestEntityEvent,
        }),
      },
    };
    const source = connectionOf();
    const events: TestEntityEvent[] = [];
    const feed = new EntityFeed(loose, {
      feeds: { subscribe: source.feeds.subscribe },
      open: () => ({}) as JobEventSource,
      opened: () => undefined,
      event: (event) => events.push(event),
    });

    feed.follow();
    source
      .handlers()
      .changed(JSON.stringify({ type: 'job-finished', failure: null }));

    expect(events).toEqual([{ type: 'job-finished', failure: null }]);
  });

  it('delivers a frame to the store handler before the parse', () => {
    const source = connectionOf();
    const frames: string[] = [];
    const events: TestEntityEvent[] = [];
    const feed = new EntityFeed(testEntityDescriptor, {
      feeds: { subscribe: source.feeds.subscribe },
      open: () => ({}) as JobEventSource,
      opened: () => undefined,
      event: (event) => events.push(event),
      frame: (data) => {
        frames.push(data);
        feed.receive(data);
      },
    });

    feed.follow();
    source.handlers().changed(JSON.stringify(batch('item')));

    expect(frames).toEqual([JSON.stringify(batch('item'))]);
    expect(events).toEqual([batch('item')]);
  });

  it('reaches the reload entry point on every open, with the replaced flag', () => {
    const { feed, source, opened } = feedOf();

    feed.follow();
    source.handlers().opened(false);
    source.handlers().opened(true);

    expect(opened).toEqual([false, true]);
  });

  it('reports a closed connection', () => {
    const { feed, source, closed } = feedOf();

    feed.follow();
    source.handlers().closed?.();

    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('leaves the connection and joins again', () => {
    const { feed, source } = feedOf();

    feed.follow();
    feed.close();

    expect(source.subscription.close).toHaveBeenCalledTimes(1);
    expect(feed.following).toBe(false);

    feed.follow();
    expect(feed.following).toBe(true);
  });

  it('retires the callbacks of a subscription that a later follow replaced', () => {
    const handlers: LiveFeedHandlers[] = [];
    const events: TestEntityEvent[] = [];
    const opened: boolean[] = [];
    const closed = vi.fn();
    const subscription = {
      active: true,
      close: vi.fn(),
      restart: vi.fn(),
      resume: vi.fn(),
    } as unknown as LiveFeedSubscription;
    const feed = new EntityFeed(testEntityDescriptor, {
      feeds: {
        subscribe: (_url, next) => {
          handlers.push(next);
          return subscription;
        },
      },
      open: () => ({}) as JobEventSource,
      opened: (replaced) => opened.push(replaced),
      event: (event) => events.push(event),
      closed,
    });

    feed.follow();
    feed.close();
    feed.follow();

    const first = handlers[0];
    const second = handlers[1];
    if (!first || !second) throw new Error('the feed did not subscribe twice');
    expect(first).not.toBe(second);

    // A callback of the earlier subscription lands nowhere, even with the current person.
    first.changed(JSON.stringify(batch('item')));
    first.opened(true);
    first.closed?.();
    expect(events).toEqual([]);
    expect(opened).toEqual([]);
    expect(closed).not.toHaveBeenCalled();

    // The same callbacks of the current subscription still reach the store handlers.
    second.changed(JSON.stringify(batch('item')));
    second.opened(false);
    second.closed?.();
    expect(events).toEqual([batch('item')]);
    expect(opened).toEqual([false]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('replaces the connection and resumes it on demand', () => {
    const { feed, source } = feedOf();

    feed.follow();
    feed.restart();
    feed.resume();

    expect(source.subscription.restart).toHaveBeenCalledTimes(1);
    expect(source.subscription.resume).toHaveBeenCalledTimes(1);
    expect(feed.active).toBe(true);
  });

  it('reports no connection before a follow', () => {
    const { feed } = feedOf();

    expect(feed.following).toBe(false);
    expect(feed.active).toBe(false);
  });
});
