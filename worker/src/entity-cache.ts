import {
  ClientClosedError,
  ConnectionTimeoutError,
  DisconnectsClientError,
  ErrorReply,
  MultiErrorReply,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
  createClient,
} from 'redis';
import { ENTITY_CACHE_SECONDS } from '@campus/application-contracts';

/** One safe text naming the Redis failure, without a key, value, or secret. */
function redisCauseOf(error: unknown, sensitive: readonly string[]): string {
  let current = error;
  if (current instanceof MultiErrorReply) {
    const first = current.errors().next().value;
    if (first !== undefined) current = first;
  }
  const label =
    current instanceof Error
      ? current.name !== 'Error'
        ? current.name
        : current.constructor.name || 'Error'
      : 'UnknownError';
  const raw =
    current instanceof Error
      ? current.message
      : typeof current === 'string'
        ? current
        : '';
  let message = raw.split(/\r?\n/, 1)[0] ?? '';
  message = Array.from(message, (char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? ' ' : char;
  }).join('');
  const redactions = [
    ...new Set(sensitive.filter((value) => value.length > 0)),
  ].sort((left, right) => right.length - left.length);
  for (const value of redactions)
    if (message.includes(value))
      message = message.split(value).join('[redacted]');
  message = message
    .replace(/"[^"]*"/g, '"[redacted]"')
    .replace(/'[^']*'/g, "'[redacted]'")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted]')
    .replace(/[?&][^\s"'<>]+/g, (match) => `${match[0]}[redacted]`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted]')
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '[redacted]',
    )
    .replace(/[A-Za-z0-9+/_=-]{16,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (message.length > 160) message = `${message.slice(0, 160)}…`;
  return message && message !== label ? `${label}: ${message}` : label;
}

/** True when the socket itself failed; a command-level refusal keeps the connection. */
function isConnectionFailure(error: unknown): boolean {
  if (
    error instanceof ClientClosedError ||
    error instanceof ConnectionTimeoutError ||
    error instanceof DisconnectsClientError ||
    error instanceof SocketClosedUnexpectedlyError ||
    error instanceof SocketTimeoutError
  )
    return true;
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  return (
    typeof code === 'string' &&
    (code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'EPIPE' ||
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      code === 'EHOSTUNREACH' ||
      code === 'ENETUNREACH')
  );
}

export class EntityCacheError extends Error {
  readonly code = 'cache-unavailable';
  /** The Redis error class and sanitized message; no key, value, or secret. */
  readonly redisCause: string;
  constructor(cause?: unknown, sensitive: readonly string[] = []) {
    const detail =
      cause === undefined ? undefined : redisCauseOf(cause, sensitive);
    super(
      detail === undefined
        ? 'cache-unavailable'
        : `cache-unavailable: ${detail}`,
    );
    this.name = 'EntityCacheError';
    this.redisCause = detail ?? 'cache-unavailable';
    if (cause !== undefined) this.cause = cause;
  }
}

/** The worker's view of Redis: records, in-flight IDs, the query generation, and events. */
export interface EntityCache {
  /** Each entry expires after its own `seconds`. */
  setRecords(
    entries: { key: string; value: string; seconds: number }[],
  ): Promise<void>;
  remove(keys: string[]): Promise<void>;
  removeMembers(key: string, members: string[]): Promise<void>;
  /** Move the expiry of members that still hold a claim to `seconds` from now. */
  extendMembers(
    key: string,
    members: readonly string[],
    seconds: number,
  ): Promise<void>;
  increment(key: string): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Seconds that a device record stays fresh after `lastEntitySync`. A Redis hit is fresh by construction.
 * A stale or unreadable stamp gets one second. A future stamp gets the full threshold.
 */
export function recordSeconds(
  lastEntitySync: string,
  now = Date.now(),
): number {
  const threshold = ENTITY_CACHE_SECONDS.device;
  const age = Math.floor((now - Date.parse(lastEntitySync)) / 1000);
  if (!Number.isFinite(age)) return 1;
  return Math.max(1, Math.min(threshold, threshold - age));
}

/** A cache that writes nothing. A full sync uses it when the Redis configuration or secret is missing. */
export const noEntityCache: EntityCache = {
  setRecords: async () => undefined,
  remove: async () => undefined,
  removeMembers: async () => undefined,
  extendMembers: async () => undefined,
  increment: async () => undefined,
  publish: async () => undefined,
  close: async () => undefined,
};

/**
 * A cache that reports `cache-unavailable` until Redis is configured. The write
 * path uses it so a missing secret or a bad configuration keeps its publication
 * rows for the relay instead of deleting them (R1-F2).
 */
export function deferredEntityCache(resolve: () => EntityCache): EntityCache {
  const cache = (): EntityCache => {
    try {
      return resolve();
    } catch (error) {
      throw new EntityCacheError(error);
    }
  };
  return {
    setRecords: (entries) => cache().setRecords(entries),
    remove: (keys) => cache().remove(keys),
    removeMembers: (key, members) => cache().removeMembers(key, members),
    extendMembers: (key, members, seconds) =>
      cache().extendMembers(key, members, seconds),
    increment: (key) => cache().increment(key),
    publish: (channel, message) => cache().publish(channel, message),
    close: async () => undefined,
  };
}

const chunk = 500;
/**
 * Memory bound of the per-client operation queue: four times the contract maximum of 64
 * parallel batches. Each pending operation holds only references to the caller's entries, and
 * only one operation at a time reaches the node-redis command queue.
 */
const operationQueueLimit = 4 * 64;

export class WorkerRedis implements EntityCache {
  private readonly client;
  private readonly secretValues: readonly string[];
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(options: {
    url: string;
    password: string;
    tls: { servername: string; ca?: Buffer } | null;
  }) {
    const url = new URL(options.url);
    this.secretValues = options.password ? [options.password] : [];
    this.client = createClient({
      username: 'worker',
      password: options.password,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 1000,
      commandOptions: { timeout: 3000 },
      socket: {
        host: url.hostname,
        port: Number(url.port || 6379),
        connectTimeout: 3000,
        reconnectStrategy: false,
        ...(options.tls
          ? {
              tls: true as const,
              servername: options.tls.servername,
              rejectUnauthorized: true,
              ...(options.tls.ca ? { ca: options.tls.ca } : {}),
            }
          : {}),
      },
    });
    this.client.on('error', () => {
      /* Batch runners report cache-unavailable. */
    });
  }

  /**
   * Serialize every Redis operation of this client. One 500-entry MULTI queues 502 commands, so
   * one operation at a time stays below the 1,000-command cap for any number of parallel callers.
   */
  private run<T>(
    work: (client: NonNullable<WorkerRedis['client']>) => Promise<T>,
    sensitive: () => readonly string[] = () => [],
  ): Promise<T> {
    if (this.pending >= operationQueueLimit)
      return Promise.reject(
        new EntityCacheError(new Error('Redis operation queue is full')),
      );
    this.pending += 1;
    const execute = async (): Promise<T> => {
      try {
        if (!this.client.isReady) {
          if (this.client.isOpen) this.client.destroy();
          await this.client.connect();
        }
        return await work(this.client);
      } catch (error) {
        if (isConnectionFailure(error)) {
          if (this.client.isOpen) this.client.destroy();
        } else if (!(error instanceof MultiErrorReply)) {
          await this.drainCommandQueue();
        }
        throw new EntityCacheError(error, [
          ...this.secretValues,
          ...sensitive(),
        ]);
      }
    };
    const result = this.tail.then(execute);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.pending -= 1;
    });
  }

  /**
   * node-redis settles a MULTI fail-fast on the first error reply while the remaining commands of
   * that transaction still wait for replies in the capped command queue. A PING reply arrives after
   * every earlier reply, so awaiting one holds the single operation slot until the transaction
   * drains. An error reply to the PING also arrives in order and proves the drain. Any other
   * barrier rejection clears the connection so the next operation reconnects cleanly.
   */
  private async drainCommandQueue(): Promise<void> {
    if (!this.client.isReady) {
      if (this.client.isOpen) this.client.destroy();
      return;
    }
    try {
      await this.client.ping();
    } catch (error) {
      if (error instanceof ErrorReply) return;
      if (this.client.isOpen) this.client.destroy();
    }
  }

  async setRecords(entries: { key: string; value: string; seconds: number }[]) {
    for (let start = 0; start < entries.length; start += chunk) {
      const slice = entries.slice(start, start + chunk);
      await this.run(
        async (client) => {
          const multi = client.multi();
          for (const entry of slice)
            multi.set(entry.key, entry.value, { EX: entry.seconds });
          await multi.exec();
        },
        () => slice.flatMap((entry) => [entry.key, entry.value]),
      );
    }
  }

  async remove(keys: string[]) {
    if (keys.length)
      await this.run(
        (client) => client.del(keys),
        () => keys,
      );
  }

  async removeMembers(key: string, members: string[]) {
    if (members.length)
      await this.run(
        (client) => client.zRem(key, members),
        () => [key, ...members],
      );
  }

  async extendMembers(
    key: string,
    members: readonly string[],
    seconds: number,
  ) {
    const score = Date.now() + seconds * 1000;
    for (let start = 0; start < members.length; start += chunk) {
      const slice = members.slice(start, start + chunk);
      await this.run(
        (client) =>
          client.zAdd(
            key,
            slice.map((value) => ({ score, value })),
            { condition: 'XX', CH: true },
          ),
        () => [key, ...slice],
      );
    }
  }

  async increment(key: string) {
    await this.run(
      (client) => client.incr(key),
      () => [key],
    );
  }

  async publish(channel: string, message: string) {
    await this.run(
      (client) => client.publish(channel, message),
      () => [channel, message],
    );
  }

  async close() {
    if (this.client.isOpen) this.client.destroy();
  }
}
