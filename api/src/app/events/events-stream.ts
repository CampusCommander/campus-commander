import type { SessionResponse } from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query';
import {
  recheckFeed,
  type EntityStreamPingReads,
} from '../entity-kit/entity-stream';
import {
  recheckJobStream,
  type JobStreamAuth,
  type JobStreamReads,
} from '../jobs/jobs-stream';
import { userDescriptor } from '../users/user-query';

/** The open device feed of one stream, with the job visibility of its caller. */
export type EventStreamDevice = EntityStreamPingReads & {
  seesEveryJob: boolean;
};

/** The open users feed of one stream, with the job visibility of its caller. */
export type EventStreamUsers = EntityStreamPingReads & {
  seesEveryJob: boolean;
};

export interface EventStreamRecheck {
  /** False ends the stream, so the browser reconnects and reads the state it may no longer see. */
  allowed: boolean;
  /** The session of this ping when the check succeeded. */
  session: SessionResponse | null;
  /** True when a counter of the opening session changed (S1 design 3.4 items 5 to 8). */
  accessChanged: boolean;
}

/**
 * One ping of the one stream (scope item 6). The job feed decides first, and its refusal is the
 * refusal of the stream. Every open feed adds the check of its own stream. A feed that is left
 * out closes the stream when the caller can now read it, so the browser reconnects and receives
 * every feed it may now see.
 *
 * Every check reads the session without sliding it, so an open tab never keeps an unattended
 * session alive (the D6 amendment).
 */
export async function recheckEventStream(input: {
  auth: JobStreamAuth;
  jobs: JobStreamReads;
  cookie: string | undefined;
  correlationId: string;
  customerId: string;
  everyJob: boolean;
  /** The open device feed, or null when the stream carries the job feed alone. */
  device: EventStreamDevice | null;
  /** The open users feed, or null when the stream does not carry it. */
  users?: EventStreamUsers | null;
  /** The open rule of the Devices stream. It runs only while the device feed is left out. */
  canOpenDevice(session: SessionResponse): Promise<boolean>;
  /** The open rule of the users feed. It runs only while the users feed is left out. */
  canOpenUsers?(session: SessionResponse): Promise<boolean>;
  /** The counters of the session that opened the stream (S1 design 3.4 item 5). */
  opening: { permissionVersion: number; scopeRevision: number };
}): Promise<EventStreamRecheck> {
  try {
    const job = await recheckJobStream({
      auth: input.auth,
      jobs: input.jobs,
      cookie: input.cookie,
      correlationId: input.correlationId,
      customerId: input.customerId,
      everyJob: input.everyJob,
      opening: input.opening,
    });
    const session = job.session;
    // A changed counter answers before every feed check, so no feed read runs (S1 design 3.4
    // item 6).
    if (job.accessChanged)
      return { allowed: false, session: null, accessChanged: true };
    if (!job.allowed || !session)
      return { allowed: false, session: null, accessChanged: false };
    let current = session;
    if (input.device) {
      const checked = await recheckFeed(deviceDescriptor, {
        auth: input.auth,
        reads: input.device,
        cookie: input.cookie,
        correlationId: input.correlationId,
        customerId: input.customerId,
        seesEveryJob: input.device.seesEveryJob,
      });
      if (!checked.allowed)
        return { allowed: false, session: null, accessChanged: false };
      current = checked.session ?? current;
    }
    if (input.users) {
      const checked = await recheckFeed(userDescriptor, {
        auth: input.auth,
        reads: input.users,
        cookie: input.cookie,
        correlationId: input.correlationId,
        customerId: input.customerId,
        seesEveryJob: input.users.seesEveryJob,
      });
      if (!checked.allowed)
        return { allowed: false, session: null, accessChanged: false };
      current = checked.session ?? current;
    }
    // A feed that the stream leaves out closes it when the caller can now open it, so the browser
    // reconnects and receives both feeds.
    if (!input.device && (await input.canOpenDevice(current)))
      return { allowed: false, session: null, accessChanged: false };
    if (
      !input.users &&
      input.canOpenUsers &&
      (await input.canOpenUsers(current))
    )
      return { allowed: false, session: null, accessChanged: false };
    return { allowed: true, session: current, accessChanged: false };
  } catch {
    return { allowed: false, session: null, accessChanged: false };
  }
}
