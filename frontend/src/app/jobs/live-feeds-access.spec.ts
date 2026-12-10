import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { LiveFeeds, type LiveFeedHandlers } from './live-feeds';
import type { JobEventSource } from './job-stream';

/**
 * The `access-changed` frame of OU slice S1 (S1 design 3.4 item 8, EC16).
 *
 * The frame reaches no subscriber. It reloads the identity once, and a successful reload restarts
 * the connection, so every subscriber reads its rows again through `opened(true)`.
 */

/** A document whose visibility a test sets. */
class FakeDocument {
  visibilityState: DocumentVisibilityState = 'visible';
  addEventListener(): void {
    /* No test hides the tab in this spec. */
  }
  removeEventListener(): void {
    /* No listener leaves. */
  }
}

/** The parts of EventSource that the service uses. */
class FakeSource {
  readyState = 0;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(name: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, event: Event = new Event(name)): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

const source = (fake: FakeSource) => fake as unknown as JobEventSource;

/** One store that follows the feed, with the calls that the service makes on it. */
function follower(sources: FakeSource[]) {
  const opened = vi.fn();
  const changed = vi.fn();
  const open = vi.fn(() => {
    const fake = new FakeSource();
    sources.push(fake);
    return source(fake);
  });
  const handlers: LiveFeedHandlers = {
    open,
    events: ['entity-batch'],
    opened,
    changed,
  };
  return { handlers, opened, changed };
}

function setup(restore: () => Promise<boolean>) {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: DOCUMENT,
        useValue: new FakeDocument() as unknown as Document,
      },
      { provide: AuthStore, useValue: { restore } },
    ],
  });
  return TestBed.inject(LiveFeeds);
}

const frame = (name: string) =>
  new MessageEvent(name, { data: `{"type":"${name}"}` });

afterEach(() => {
  vi.useRealTimers();
});

it('reloads the identity once and restarts the connection for every subscriber', async () => {
  const restore = vi.fn().mockResolvedValue(true);
  const feeds = setup(restore);
  const sources: FakeSource[] = [];
  const one = follower(sources);
  const two = follower(sources);
  feeds.subscribe('/api/events', one.handlers);
  feeds.subscribe('/api/events', two.handlers);
  sources[0]?.emit('open');
  one.opened.mockClear();
  two.opened.mockClear();

  sources[0]?.emit('access-changed', frame('access-changed'));
  await Promise.resolve();
  await Promise.resolve();

  expect(restore).toHaveBeenCalledTimes(1);
  // The connection restarts, and the frame reaches no subscriber.
  expect(sources).toHaveLength(2);
  expect(one.changed).not.toHaveBeenCalled();
  expect(two.changed).not.toHaveBeenCalled();

  sources[1]?.emit('open');
  expect(one.opened).toHaveBeenCalledWith(true);
  expect(two.opened).toHaveBeenCalledWith(true);
});

it('starts no second reload while one is in flight', async () => {
  let resolveRestore: (value: boolean) => void = () => undefined;
  const restore = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        resolveRestore = resolve;
      }),
  );
  const feeds = setup(restore);
  const sources: FakeSource[] = [];
  const one = follower(sources);
  feeds.subscribe('/api/events', one.handlers);
  sources[0]?.emit('open');

  sources[0]?.emit('access-changed', frame('access-changed'));
  sources[0]?.emit('access-changed', frame('access-changed'));
  expect(restore).toHaveBeenCalledTimes(1);

  resolveRestore(false);
  await Promise.resolve();
  await Promise.resolve();
  // A reload that answers false leaves the reopen rule as it stands.
  expect(sources).toHaveLength(1);
});
