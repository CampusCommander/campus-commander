import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  googleCustomerIdSchema,
  userAccountRefusalSchema,
  userPasswordResetSchema,
  type JobFailure,
  type SessionResponse,
  type UserPasswordReset,
  type UserPasswordResetRequest,
} from '@campus/application-contracts';
import {
  failure,
  GoogleUserReader,
  loadCredentialCipher,
  passwordResetClient,
  readPasswordResetUser,
  sendPasswordReset,
  type BatchHttpClient,
  type DelegatedCredential,
  type PasswordResetUser,
} from '@campus/google-connection';
import type { ConfigurationService } from '../configuration/configuration.service';
import type { DatabaseService } from '../database/database.service';

/** The time of steps 1 to 3 together: the key, the reads of Google, and the admission. */
const PREPARE_MS = 15_000;
/** The time of the one send. */
const SEND_MS = 10_000;
/** The longest time from the start of the admission to the send. */
const ADMISSION_MS = 5_000;

/** The answer of `cc.begin_user_password_reset`. The envelope stays encrypted. */
const startedSchema = z.object({
  outcome: z.literal('started'),
  customerId: googleCustomerIdSchema,
  generation: z.number().int().positive(),
  credentialId: z.uuid(),
  envelope: z.unknown(),
});
type StartedReset = z.infer<typeof startedSchema>;
const beginSchema = z.discriminatedUnion('outcome', [
  startedSchema,
  z.object({ outcome: z.literal('existing'), reset: userPasswordResetSchema }),
  z.object({
    outcome: z.literal('account-protected'),
    refusal: userAccountRefusalSchema,
  }),
  z.object({
    outcome: z.enum([
      'forbidden',
      'not-found',
      'request-conflict',
      'connection-changed',
      'reset-running',
    ]),
  }),
]);

/** The answer of `cc.admit_user_password_send`. Only `admitted` permits the send. */
const admissionSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('admitted') }),
  z.object({
    outcome: z.enum(['refused', 'settled']),
    reset: userPasswordResetSchema,
  }),
]);

const unavailable = () =>
  new ServiceUnavailableException({ reason: 'user-store-unavailable' });

/** Run a function after some milliseconds. The answer stops the timer. */
export type StartTimer = (run: () => void, milliseconds: number) => () => void;
const startTimeout: StartTimer = (run, milliseconds) => {
  const timer = setTimeout(run, milliseconds);
  return () => clearTimeout(timer);
};

/**
 * One abort signal with a timer that starts again. A Google client binds its signal once, so one
 * signal serves the reads and the send. The timer closes over the controller alone.
 */
function createDeadline(startTimer: StartTimer) {
  const controller = new AbortController();
  let stop: () => void = () => undefined;
  return {
    signal: controller.signal,
    start(milliseconds: number) {
      stop();
      stop = startTimer(() => controller.abort(), milliseconds);
    },
    stop: () => stop(),
  };
}
type Deadline = ReturnType<typeof createDeadline>;

/**
 * The password reset of one user (Users S4 design sections 3 to 6). The API sends the password to
 * Google inside the request, so that no store holds it. The value is an argument on its way to
 * `sendPasswordReset`. No field, timer, SQL value, log line, error, or answer takes it.
 *
 * Each SQL function runs as its own statement, so no transaction and no pool client stays open
 * during a Google call. Nothing here follows the connection of the browser, so a reset goes on after
 * a disconnect.
 */
export class UserPasswordResets {
  private readonly roles = new GoogleUserReader();
  private readonly now: () => number;
  private readonly startTimer: StartTimer;

  /** `now` is a monotonic clock in milliseconds. */
  constructor(
    private readonly database: DatabaseService,
    private readonly configuration: ConfigurationService,
    options: { now?: () => number; startTimer?: StartTimer } = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.startTimer = options.startTimer ?? startTimeout;
  }

  /** Start one reset and run it, or answer the stored one of a repeated request. */
  async reset(
    session: SessionResponse,
    change: UserPasswordResetRequest,
    correlationId: string,
  ): Promise<UserPasswordReset> {
    // The row of the reset is as old as the begin, so its time starts before the begin.
    const receivedAt = this.now();
    const begun = await this.begin(session, change, correlationId);
    if ('reset' in begun) return begun.reset;
    const deadline = createDeadline(this.startTimer);
    deadline.start(PREPARE_MS);
    try {
      return await this.run(session, change, begun, deadline, receivedAt);
    } finally {
      deadline.stop();
    }
  }

  /** The stored outcome of one reset, for the person who started it. */
  async read(
    session: SessionResponse,
    requestId: string,
  ): Promise<UserPasswordReset> {
    let stored: unknown;
    try {
      stored = await this.call(
        'SELECT cc.read_user_password_reset($1,$2,$3) AS result',
        [...this.actor(session), requestId],
      );
    } catch {
      throw unavailable();
    }
    // Another person and an unknown ID read the same answer.
    if (stored === null)
      throw new NotFoundException({ reason: 'password-reset-not-found' });
    return this.stored(stored);
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  /** The `result` column of one statement. */
  private async call(text: string, values: unknown[]): Promise<unknown> {
    const { rows } = await this.database.connection.query(text, values);
    return rows[0]?.['result'];
  }

  private stored(value: unknown): UserPasswordReset {
    const parsed = userPasswordResetSchema.safeParse(value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }

  /** The begin tests the person, the request ID, the user, and the protection. */
  private async begin(
    session: SessionResponse,
    { requestId, userId, changeAtNextSignIn }: UserPasswordResetRequest,
    correlationId: string,
  ): Promise<StartedReset | { reset: UserPasswordReset }> {
    let answer: unknown;
    try {
      answer = await this.call(
        'SELECT cc.begin_user_password_reset($1,$2,$3,$4,$5,$6) AS result',
        [
          ...this.actor(session),
          requestId,
          userId,
          changeAtNextSignIn,
          correlationId,
        ],
      );
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== '42501')
        throw unavailable();
      answer = { outcome: 'forbidden' };
    }
    const begun = beginSchema.safeParse(answer);
    if (!begun.success) throw unavailable();
    switch (begun.data.outcome) {
      case 'started':
      case 'existing':
        return begun.data;
      case 'forbidden':
        throw new ForbiddenException({ reason: 'forbidden' });
      case 'not-found':
        throw new NotFoundException({ reason: 'user-not-found' });
      case 'account-protected':
        throw new ConflictException({
          reason: 'account-protected',
          refusal: begun.data.refusal,
        });
      default:
        throw new ConflictException({ reason: begun.data.outcome });
    }
  }

  /** The five steps after the begin. A fault before the send settles the reset as Failed. */
  private async run(
    session: SessionResponse,
    change: UserPasswordResetRequest,
    begun: StartedReset,
    deadline: Deadline,
    receivedAt: number,
  ): Promise<UserPasswordReset> {
    const { requestId, userId } = change;
    const { signal } = deadline;
    // Step 1: the stored connection credential.
    let credential: DelegatedCredential;
    try {
      credential = this.open(begun);
    } catch {
      return this.settle(requestId, 'failed', 'key-unavailable');
    }

    // Step 2: one token for the read and the send, the live user, and the live roles.
    const live = await this.readLive(
      credential,
      begun.customerId,
      userId,
      signal,
    );
    if ('reason' in live) return this.settle(requestId, 'failed', live.reason);

    // Step 3: the admission repeats each test with the live values. It admits an open reset of any
    // age, so it runs only inside the time of the first three steps. The clock decides beside the
    // timer, because a process that paused can get here before its overdue timer runs.
    const startedAt = this.now();
    if (signal.aborted || startedAt - receivedAt > PREPARE_MS)
      return this.settle(requestId, 'failed', 'interrupted');
    let answer: unknown;
    try {
      answer = await this.call(
        'SELECT cc.admit_user_password_send($1,$2,$3,$4) AS result',
        [...this.actor(session), requestId, JSON.stringify(live.values)],
      );
    } catch {
      return this.settle(requestId, 'failed', 'interrupted');
    }
    const admission = admissionSchema.safeParse(answer);
    if (!admission.success) throw unavailable();
    if (admission.data.outcome !== 'admitted') return admission.data.reset;

    // Step 4: the one send. The clock test is the last one before the request leaves.
    deadline.start(SEND_MS);
    let left = false;
    const sent = await sendPasswordReset(live.client, change, signal, () => {
      left = this.now() - startedAt <= ADMISSION_MS;
      return left;
    });

    // Step 5: the answer is the stored reset, never the local outcome.
    try {
      return await this.settle(requestId, sent.outcome, sent.reason);
    } catch (error) {
      if (!left) throw error;
      // The request left, and no store holds its result. The job timer settles it as Unknown.
      return { outcome: 'unknown', reason: 'interrupted', refusal: null };
    }
  }

  /** Open the sealed connection credential of the begin. Each reset reads the key again. */
  private open(begun: StartedReset): DelegatedCredential {
    const google = this.configuration.deployment?.googleConnection;
    if (!google) throw new Error('The connection key is not configured.');
    return loadCredentialCipher(google, (reference) =>
      this.configuration.secret(reference),
    ).open(begun.envelope, {
      recordId: begun.credentialId,
      customerId: begun.customerId,
      generation: begun.generation,
    });
  }

  /** The client of the send with the seven live values, or the code of the read that failed. */
  private async readLive(
    credential: DelegatedCredential,
    customerId: string,
    userId: string,
    signal: AbortSignal,
  ): Promise<
    | {
        client: BatchHttpClient;
        values: PasswordResetUser & { hasAdminRole: boolean };
      }
    | { reason: JobFailure }
  > {
    try {
      const client = await passwordResetClient(credential, signal);
      const user = await readPasswordResetUser(client, userId, signal);
      if (user === null) return { reason: 'not-found' };
      const hasAdminRole = await this.roles.holdsAdminRole(
        credential,
        customerId,
        userId,
        signal,
      );
      return { client, values: { ...user, hasAdminRole } };
    } catch (error) {
      return { reason: failure(error).code };
    }
  }

  /** Write the outcome, and answer the stored reset. An earlier outcome stays. */
  private async settle(
    requestId: string,
    outcome: 'done' | 'failed' | 'unknown',
    reason: JobFailure | null,
  ): Promise<UserPasswordReset> {
    let stored: unknown;
    try {
      stored = await this.call(
        'SELECT cc.settle_user_password_reset($1,$2,$3) AS result',
        [requestId, outcome, reason],
      );
    } catch {
      throw unavailable();
    }
    return this.stored(stored);
  }
}
