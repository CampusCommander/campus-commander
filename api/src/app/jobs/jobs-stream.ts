import type { SessionResponse } from '@campus/application-contracts';
import { seesEveryJob } from './job-visibility';

/** The session check of the jobs stream ping. */
export interface JobStreamAuth {
  authenticate(
    cookie: string | undefined,
    action: string,
    correlationId: string,
    options: { slide: boolean },
  ): Promise<SessionResponse>;
}

/** The read that resolves the customer of a session. */
export interface JobStreamReads {
  customer(session: SessionResponse): Promise<string>;
}

export interface JobStreamRecheck {
  /** False ends the stream, so the browser reconnects and reads the state it may no longer see. */
  allowed: boolean;
  /** The session of this ping when the check succeeded. */
  session: SessionResponse | null;
  /**
   * True when the opening counters of the stream no longer match the session (S1 design 3.4
   * item 5). The caller then writes the `access-changed` frame before it closes the stream.
   */
  accessChanged: boolean;
}

/**
 * One ping of the jobs stream (section 3.3). The session and both read actions must still hold for the
 * customer that opened the stream. A session whose every-job answer changed (coverage all of
 * jobs:read or jobs:manage, or audit:read at platform scope) closes the stream.
 *
 * The opening `permissionVersion` and `scopeRevision` decide first (S1 design 3.4 item 5): a changed
 * counter answers `accessChanged` before `jobs.customer` runs and before every visibility test.
 */
export async function recheckJobStream(input: {
  auth: JobStreamAuth;
  jobs: JobStreamReads;
  cookie: string | undefined;
  correlationId: string;
  customerId: string;
  everyJob: boolean;
  /** The counters of the session that opened the stream. */
  opening: { permissionVersion: number; scopeRevision: number };
}): Promise<JobStreamRecheck> {
  try {
    const session = await input.auth.authenticate(
      input.cookie,
      'identity:read',
      input.correlationId,
      { slide: false },
    );
    if (
      session.identity.permissionVersion !== input.opening.permissionVersion ||
      session.identity.scopeRevision !== input.opening.scopeRevision
    )
      return { allowed: false, session: null, accessChanged: true };
    const customerId = await input.jobs.customer(session);
    return {
      allowed:
        customerId === input.customerId &&
        seesEveryJob(session) === input.everyJob,
      session,
      accessChanged: false,
    };
  } catch {
    return { allowed: false, session: null, accessChanged: false };
  }
}
