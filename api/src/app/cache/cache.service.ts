import {
  Injectable,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createClient } from 'redis';
import { ConfigurationService } from '../configuration/configuration.service';
import {
  addMembersScript,
  listSliceScript,
  memberChunks,
  replaceListScript,
} from './cache-sets';

@Injectable()
export class CacheService implements OnApplicationShutdown {
  private readonly client;
  private connecting?: Promise<void>;

  constructor(configuration: ConfigurationService) {
    const service = configuration.deployment?.services.redis;
    if (!service || !configuration.deployment?.applicationAuth) return;
    const url = new URL(service.endpoint.url);
    const transport = service.endpoint.tls;
    this.client = createClient({
      username: 'default',
      password: configuration
        .secret(service.passwordSecretRef)
        .toString('utf8'),
      disableOfflineQueue: true,
      commandsQueueMaxLength: 100,
      commandOptions: { timeout: 3000 },
      socket: {
        host: url.hostname,
        port: Number(url.port || 6379),
        connectTimeout: 3000,
        reconnectStrategy: false,
        ...(transport.mode !== 'disabled'
          ? {
              tls: true as const,
              servername: url.hostname,
              rejectUnauthorized: true,
              ...(transport.mode === 'private-ca'
                ? { ca: configuration.secret(transport.caSecretRef) }
                : {}),
            }
          : {}),
      },
    });
    this.client.on('error', () => {
      /* Authentication fails closed when Redis fails. */
    });
  }

  private async connection() {
    if (!this.client)
      throw new ServiceUnavailableException(
        'The session service is unavailable.',
      );
    if (!this.client.isReady) {
      this.connecting ??= this.client
        .connect()
        .then(() => undefined)
        .finally(() => {
          this.connecting = undefined;
        });
      await this.connecting;
    }
    return this.client;
  }

  private async execute<T>(
    run: (client: NonNullable<CacheService['client']>) => Promise<T>,
  ): Promise<T> {
    const client = await this.connection();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(client),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            if (client.isOpen) client.destroy();
            reject(
              new ServiceUnavailableException('The session service timed out.'),
            );
          }, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async get(key: string) {
    return this.execute((client) => client.get(key));
  }
  async consume(key: string) {
    return this.execute((client) => client.getDel(key));
  }
  async set(key: string, value: string, seconds: number) {
    return this.execute((client) => client.set(key, value, { EX: seconds }));
  }
  async reserve(key: string, owner: string, seconds: number) {
    return this.execute((client) =>
      client.set(key, owner, { EX: seconds, NX: true }),
    );
  }
  /**
   * Reserve a claim when it is free, or read the current owner in the same atomic script
   * (review round 2, R5). The owner is the stored claim value when the key was occupied.
   */
  async reserveOrOwner(
    key: string,
    owner: string,
    seconds: number,
  ): Promise<{ reserved: boolean; owner: string | null }> {
    const result = await this.execute((client) =>
      client.eval(
        "local current=redis.call('GET',KEYS[1]); if current==false then redis.call('SET',KEYS[1],ARGV[1],'EX',tonumber(ARGV[2])); return {1,''} end return {0,current}",
        { keys: [key], arguments: [owner, String(seconds)] },
      ),
    );
    const values = Array.isArray(result) ? result : [];
    const reserved = Number(values[0]) === 1;
    const current = values[1];
    return {
      reserved,
      owner:
        reserved || current === null || current === undefined || current === ''
          ? null
          : String(current),
    };
  }
  async release(key: string, owner: string) {
    return this.execute((client) =>
      client.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
        { keys: [key], arguments: [owner] },
      ),
    );
  }
  async remove(key: string) {
    return this.execute((client) => client.del(key));
  }
  async replace(key: string, expected: string, value: string) {
    return this.execute((client) =>
      client.eval(
        "local ttl=redis.call('TTL',KEYS[1]); if ttl>0 and redis.call('GET',KEYS[1])==ARGV[1] then redis.call('SET',KEYS[1],ARGV[2],'EX',ttl); return 1 end return 0",
        { keys: [key], arguments: [expected, value] },
      ),
    );
  }
  /** Write only if the value still equals `expected`. A null `expected` requires an absent key. */
  async swap(
    key: string,
    expected: string | null,
    value: string,
    seconds: number,
  ): Promise<boolean> {
    const result = await this.execute((client) =>
      client.eval(
        "local current=redis.call('GET',KEYS[1]); if (ARGV[1]=='absent' and current==false) or (ARGV[1]=='equal' and current==ARGV[2]) then redis.call('SET',KEYS[1],ARGV[3],'EX',tonumber(ARGV[4])); return 1 end return 0",
        {
          keys: [key],
          arguments: [
            expected === null ? 'absent' : 'equal',
            expected ?? '',
            value,
            String(seconds),
          ],
        },
      ),
    );
    return result === 1;
  }
  async expire(key: string, seconds: number) {
    return this.execute((client) => client.expire(key, seconds));
  }
  async exists(key: string) {
    return this.execute((client) => client.exists(key));
  }
  /** Publish one event on a channel. The job service and the relay carry the job events. */
  async publish(channel: string, message: string) {
    return this.execute((client) => client.publish(channel, message));
  }
  /** Increment one counter. The relay bumps the query generation of a published change (D10). */
  async increment(key: string) {
    return this.execute((client) => client.incr(key));
  }
  /** Claim members for `seconds` each. Returns the members that held no live claim. */
  async addMembers(
    key: string,
    members: readonly string[],
    seconds: number,
  ): Promise<string[]> {
    const added: string[] = [];
    for (const chunk of memberChunks(members)) {
      const result = await this.execute((client) =>
        client.eval(addMembersScript, {
          keys: [key],
          arguments: [String(seconds), ...chunk],
        }),
      );
      if (Array.isArray(result)) added.push(...result.map(String));
    }
    return added;
  }
  async removeMembers(key: string, members: readonly string[]): Promise<void> {
    for (const chunk of memberChunks(members))
      await this.execute((client) => client.zRem(key, [...chunk]));
  }
  /** Values of many keys, 500 per round trip. A missing key reads as null. */
  async getMany(keys: readonly string[]): Promise<(string | null)[]> {
    const values: (string | null)[] = [];
    for (const chunk of memberChunks(keys, 500)) {
      const result = await this.execute((client) => client.mGet(chunk));
      values.push(
        ...result.map((value) => (value === null ? null : String(value))),
      );
    }
    return values;
  }
  /** The list length and `count` items from `start`, read in one script. */
  async listSlice(
    key: string,
    start: number,
    count: number,
  ): Promise<{ length: number; ids: string[] }> {
    const result = await this.execute((client) =>
      client.eval(listSliceScript, {
        keys: [key],
        arguments: [String(start), String(start + count - 1)],
      }),
    );
    const [length, ids] = Array.isArray(result) ? result : [0, []];
    return {
      length: Number(length),
      ids: Array.isArray(ids) ? ids.map(String) : [],
    };
  }
  /** Replace a list in one script so a full queue never leaves a half-open transaction. */
  async replaceList(
    key: string,
    ids: readonly string[],
    seconds: number,
  ): Promise<void> {
    await this.execute((client) =>
      client.eval(replaceListScript, {
        keys: [key],
        arguments: [String(seconds), ...ids],
      }),
    );
  }
  /** A new connection with the same options for pub/sub. Null when Redis is not configured. */
  subscriber() {
    return this.client?.duplicate() ?? null;
  }
  async onApplicationShutdown() {
    if (this.client?.isOpen) this.client.destroy();
  }
}
