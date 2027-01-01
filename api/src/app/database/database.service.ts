import {
  Injectable,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import { ConfigurationService } from '../configuration/configuration.service';
import { captureRequestMark, withoutMark } from '../error-log';
import type { SecurityEvent } from '@campus/application-contracts';

export type { SecurityEvent } from '@campus/application-contracts';

/** The part of a pool or a client that runs one statement. */
interface StatementSink {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

/**
 * The application database. Each statement that completes through the pool marks the request of
 * its caller (OU slice S1, design section 3.9). Transaction control and audit rows set no mark,
 * and a statement inside a replayable transaction sets none until `COMMIT` is sent.
 */
@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly pool?: Pool;
  /** The marked view of each pool and client, so the wrapper keeps one identity per target. */
  private readonly markedViews = new WeakMap<object, object>();
  /** The raw target of each marked view, so `audit` writes without a mark. */
  private readonly rawTargets = new WeakMap<object, object>();

  constructor(configuration: ConfigurationService) {
    const service = configuration.deployment?.services.applicationDatabase;
    if (!service || !configuration.deployment?.applicationAuth) return;
    const url = new URL(service.endpoint.url);
    const tls = service.endpoint.tls;
    this.pool = new Pool({
      host: url.hostname,
      port: Number(url.port || 5432),
      database: service.database,
      user: service.role,
      password: configuration
        .secret(service.passwordSecretRef)
        .toString('utf8')
        .replace(/\r?\n$/, ''),
      ssl:
        tls.mode === 'disabled'
          ? false
          : {
              rejectUnauthorized: true,
              checkServerIdentity: (_hostname, certificate) =>
                checkServerIdentity(url.hostname, certificate),
              ...(tls.mode === 'private-ca'
                ? { ca: configuration.secret(tls.caSecretRef) }
                : {}),
            },
      max: 4,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      query_timeout: 5000,
      idle_in_transaction_session_timeout: 5000,
      application_name: 'campus-commander-api',
    });
    this.pool.on('error', () => {
      /* Requests report dependency failure without exposing credentials. */
    });
  }

  /**
   * The pool, with a marked `query` and a `connect` that returns a marked client. The getter reads
   * `this.pool` at each call, so a pool that a suite assigns after construction works unchanged.
   */
  get connection(): Pool {
    const pool = this.pool;
    if (!pool)
      throw new ServiceUnavailableException(
        'The application database is unavailable.',
      );
    return this.marked(pool) as Pool;
  }

  /**
   * One transaction. A statement of `run` marks its request when it completes, also when the
   * transaction later rolls back. The control statements set no mark.
   *
   * `replayable: true` states the caller rule: the callback uses only its client, calls no
   * service, and writes no file. Its statements set no mark, and the request is marked right
   * before `COMMIT` is sent, so a lost `COMMIT` answer keeps its refusal (design section 3.9).
   *
   * `sessionLockKey` takes that session advisory lock before `beforeBegin` and holds it until
   * after `COMMIT` or `ROLLBACK`. `beforeBegin` runs outside a transaction on the same client, so
   * it may wait for another connection only while it holds the lock, and it may write a file. No
   * transaction is open during `beforeBegin`.
   *
   * A client that may hold the session lock never returns to the pool. A lock request without an
   * answer can hold the lock on the server, and `ROLLBACK` releases no session lock. Such a
   * client is discarded, which ends its session and releases the lock. When `pg_advisory_unlock`
   * fails after a committed transaction, the database error replaces the answer, so the caller
   * does not run its post-commit work on a lock that another session still waits for.
   *
   * A failed `BEGIN` can still have opened a transaction on the server when its reply is lost.
   * After any failed transaction that attempted `BEGIN`, `ROLLBACK` confirms a clean client
   * before normal release. A client whose rollback fails is discarded, and the original error
   * answers the caller.
   */
  async transaction<T>(
    run: (client: PoolClient) => Promise<T>,
    options: {
      replayable?: boolean;
      sessionLockKey?: string;
      beforeBegin?: (client: PoolClient) => Promise<void>;
    } = {},
  ): Promise<T> {
    const pool = this.pool;
    if (!pool)
      throw new ServiceUnavailableException(
        'The application database is unavailable.',
      );
    const client = await pool.connect();
    let lockAttempted = false;
    let sessionLocked = false;
    let beginAttempted = false;
    let committed = false;
    let eviction: Error | undefined;
    let result: T | undefined;
    let failure: unknown;
    let failed = false;
    try {
      if (options.sessionLockKey !== undefined) {
        lockAttempted = true;
        await client.query('SELECT pg_advisory_lock($1::bigint)', [
          options.sessionLockKey,
        ]);
        sessionLocked = true;
      }
      if (options.beforeBegin !== undefined) {
        await options.beforeBegin(this.marked(client) as PoolClient);
      }
      beginAttempted = true;
      await client.query('BEGIN');
      result = options.replayable
        ? await withoutMark(() => run(this.marked(client) as PoolClient))
        : await run(this.marked(client) as PoolClient);
      if (options.replayable) captureRequestMark()();
      await client.query('COMMIT');
      committed = true;
    } catch (error) {
      failed = true;
      failure = error;
      // No transaction is open before `BEGIN`, and after an uncertain lock request the
      // connection waits behind that request, so no `ROLLBACK` is sent then. A failed
      // `BEGIN` can still have opened a transaction on the server when its reply is lost, so
      // a rollback confirms a clean client before release.
      if (beginAttempted && !committed) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          eviction = new Error('The transaction could not be rolled back.', {
            cause: rollbackError,
          });
        }
      }
    } finally {
      if (lockAttempted && !sessionLocked) {
        eviction = new Error('The session lock could not be acquired.');
      } else if (sessionLocked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1::bigint)', [
            options.sessionLockKey,
          ]);
        } catch (error) {
          eviction = new Error('The session lock could not be released.', {
            cause: error,
          });
        }
      }
      if (eviction) client.release(eviction);
      else client.release();
    }
    // A committed transaction answers only after the lock is gone. A failed transaction keeps
    // its own error, and the discarded client releases the lock when its session ends.
    if (committed && eviction) throw eviction;
    if (failed) throw failure;
    return result as T;
  }

  async audit(
    event: SecurityEvent,
    correlationId: string,
    actorId?: string,
    detail?: string,
    client: Pool | PoolClient = this.connection,
  ) {
    // An audit row records one real attempt, so it sets no mark (design section 3.9).
    const target = (this.rawTargets.get(client) ?? client) as Pool | PoolClient;
    // The definer writer records the row (design section 5). The runtime role holds SELECT only
    // on cc.security_events and EXECUTE on this function.
    await target.query('SELECT cc.record_security_event($1,$2,$3,$4,$5)', [
      randomUUID(),
      actorId ?? null,
      event,
      correlationId,
      detail ?? null,
    ]);
  }

  async onApplicationShutdown() {
    await this.pool?.end();
  }

  /** The marked view of one pool or client. */
  private marked<T extends object>(target: T): T {
    const held = this.markedViews.get(target);
    if (held) return held as T;
    const view = new Proxy(target, {
      get: (inner, property) => {
        if (property === 'query')
          return (text: string, values?: unknown[]) =>
            this.markedStatement(inner as StatementSink, text, values);
        if (property === 'connect')
          return (...args: unknown[]) => {
            const connected = (
              inner as unknown as {
                connect(...values: unknown[]): unknown;
              }
            ).connect(...args);
            return connected instanceof Promise
              ? connected.then((client) => this.marked(client as object))
              : connected;
          };
        const value = Reflect.get(inner, property, inner) as unknown;
        return typeof value === 'function' ? value.bind(inner) : value;
      },
    });
    this.markedViews.set(target, view);
    this.rawTargets.set(view, target);
    return view;
  }

  /** Run one statement and mark the request that sent it when it completes. */
  private async markedStatement<T>(
    target: StatementSink,
    text: string,
    values?: unknown[],
  ): Promise<T> {
    // Capture the caller's mark before the statement, never in a pool callback.
    const mark = captureRequestMark();
    const result = await target.query(text, values);
    mark();
    return result as T;
  }
}
