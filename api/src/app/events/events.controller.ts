import {
  Controller,
  ForbiddenException,
  Get,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type {
  DeviceSyncState,
  EntityEvent,
  JobEvent,
  SessionResponse,
  UserSyncState,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { ConfigurationService } from '../configuration/configuration.service';
import { DeviceEventsService } from '../devices/device-events.service';
import { streamEvents, type StreamFeed } from '../devices/device-events';
import { deviceForward } from '../devices/device-stream';
import { entityListener } from '../devices/devices.controller';
import { DevicesService } from '../devices/devices.service';
import { seesEveryJob } from '../jobs/jobs';
import { jobListener } from '../jobs/jobs.controller';
import { JobsService } from '../jobs/jobs.service';
import { userForward } from '../users/user-stream';
import { UsersService } from '../users/users.service';
import {
  deviceReadable,
  recheckEventStream,
  userReadable,
} from './events-stream';

/** One event of the one stream. The two feeds read disjoint channel schemas. */
type StreamEvent = JobEvent | EntityEvent;

@Controller('api/events')
@UseGuards(AuthGuard)
export class EventsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly devices: DevicesService,
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly deviceEvents: DeviceEventsService,
    private readonly configuration: ConfigurationService,
  ) {}

  /** Server-Sent Events for the job feed and the device and users feeds of this caller. */
  @Get()
  async events(
    @Req() request: AuthenticatedRequest,
    @Res() response: Response,
  ): Promise<void> {
    // The job feed opens under the open rule of the Jobs stream, and its refusal is this route's.
    const customerId = await this.jobs.customer(request.session);
    const everyJob = seesEveryJob(request.session, customerId);
    const device = await this.deviceFeed(
      request.session,
      customerId,
      request.correlationId,
    );
    // A holder of jobs:read or jobs:manage at platform or district scope receives every failure.
    const deviceEveryJob = device
      ? this.devices.jobVisibility(request.session, customerId)
      : false;
    const user = await this.userFeed(
      request.session,
      customerId,
      request.correlationId,
    );
    const userEveryJob = user
      ? seesEveryJob(request.session, customerId)
      : false;
    const forwardDevice = deviceForward(deviceEveryJob, {
      jobFailure: (jobId) =>
        this.devices.jobFailure(request.session, customerId, jobId),
      sync: () => this.devices.sync(request.session),
    });
    const forwardUser = userForward(userEveryJob, {
      jobFailure: (jobId) =>
        this.devices.jobFailure(request.session, customerId, jobId),
      sync: () => this.users.sync(request.session),
    });
    const feeds: StreamFeed<StreamEvent>[] = [
      {
        listener: jobListener,
        forward: async (event, failed) => {
          if (failed || event.type !== 'job-changed') return null;
          if (everyJob) return { event };
          // The same predicate as every job read decides the event of another person's job.
          const visible = await this.jobs.visible(
            request.session,
            customerId,
            event.requestedBy,
          );
          return visible ? { event } : null;
        },
      },
    ];
    // A caller without devices:read, or a customer without a sync, receives the job feed alone.
    if (device)
      feeds.push({
        listener: entityListener,
        // Section 3.1: no job ID, no job record, no requester, and no failure that the caller cannot see.
        // A user refresh shares the channel, and the Devices feed forwards device events alone (A section 8).
        forward: (event, failed) => {
          if (event.type === 'job-changed') return null;
          if (event.type === 'entity-batch' && event.entityType !== 'device')
            return null;
          if (event.type === 'full-sync' && event.entityType !== 'device')
            return null;
          if (
            event.type === 'job-finished' &&
            event.job.entityType !== 'device'
          )
            return null;
          return forwardDevice(event, failed);
        },
      });
    // A caller without users:read, or a customer without a user sync, receives no user event.
    if (user)
      feeds.push({
        listener: entityListener,
        // A device refresh shares the channel, and the users feed forwards user events alone
        // (A section 8). Every event names its entity type `user` (A section 15.4).
        forward: (event, failed) => {
          if (event.type === 'job-changed') return null;
          if (event.type === 'entity-batch' && event.entityType !== 'user')
            return null;
          if (event.type === 'full-sync' && event.entityType !== 'user')
            return null;
          if (event.type === 'job-finished' && event.job.entityType !== 'user')
            return null;
          return forwardUser(event, failed);
        },
      });
    const started = await streamEvents<StreamEvent>(response, {
      customerId,
      fanout: this.deviceEvents.fanout,
      feeds,
      begin: () => {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
      },
      // One ping interval for both feeds (scope item 6). The rechecks leave the idle timeout alone,
      // so an open tab never keeps an unattended session alive.
      recheck: async () => {
        const checked = await recheckEventStream({
          auth: this.auth,
          jobs: this.jobs,
          cookie: request.headers.cookie,
          correlationId: request.correlationId,
          customerId,
          everyJob,
          device: device
            ? {
                seesEveryJob: deviceEveryJob,
                current: (session) =>
                  this.deviceFeed(session, customerId, request.correlationId),
                jobVisibility: (session, id) =>
                  this.devices.jobVisibility(session, id),
              }
            : null,
          users: user
            ? {
                seesEveryJob: userEveryJob,
                current: (session) =>
                  this.userFeed(session, customerId, request.correlationId),
                jobVisibility: (session, id) => seesEveryJob(session, id),
              }
            : null,
          canOpenDevice: (session) => this.canOpenDevice(session, customerId),
          canOpenUsers: (session) => this.canOpenUsers(session, customerId),
        });
        if (checked.session) request.session = checked.session;
        return checked.allowed;
      },
    });
    if (!started && !response.headersSent)
      throw new ServiceUnavailableException({ reason: 'events-unavailable' });
  }

  /**
   * The open rule of the Devices stream for this caller: the customer has a sync, and the caller
   * holds devices:read for it. It reads null when the caller cannot open the device feed, and the
   * stream carries the job feed alone. A sync read that fails refuses the stream, as the Devices
   * stream refuses it. The ping of an open device feed asks the same rule again.
   *
   * The protected sync read denies a caller without devices:read with SQLSTATE 42501, which
   * `DevicesService` raises as ForbiddenException before `authorize` runs. That denial leaves the
   * feed out, like a refusal of `authorize`. Every other store failure refuses the stream.
   */
  private async deviceFeed(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<DeviceSyncState | null> {
    try {
      const sync = await this.devices.sync(session);
      if (sync?.customerId !== customerId) return null;
      await this.auth.authorize(
        session,
        'devices:read',
        { kind: 'district', customerId },
        correlationId,
      );
      return sync;
    } catch (error) {
      // A caller without devices:read is left out of the device feed. Every other failure refuses.
      // The sync read denies that caller in the database, so both the read and the rule raise here.
      if (error instanceof ForbiddenException) return null;
      throw error;
    }
  }

  /** True when the caller can now open the device feed that this stream leaves out. */
  private async canOpenDevice(
    session: SessionResponse,
    customerId: string,
  ): Promise<boolean> {
    if (
      !deviceReadable(this.configuration.deployment?.phase, session, customerId)
    )
      return false;
    const sync = await this.devices.sync(session);
    return sync?.customerId === customerId;
  }

  /**
   * The open rule of the users feed for this caller: the customer has a user sync, and the caller
   * holds users:read for it. It reads null when the caller cannot open the users feed, and the
   * stream carries no user event. A sync read that fails refuses the stream. The ping of an open
   * users feed asks the same rule again (document A section 8).
   *
   * The protected sync read denies a caller without users:read with SQLSTATE 42501, which
   * `UsersService` raises as ForbiddenException before `authorize` runs. That denial leaves the
   * feed out, like a refusal of `authorize`. Every other store failure refuses the stream.
   */
  private async userFeed(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<UserSyncState | null> {
    try {
      const sync = await this.users.sync(session);
      if (sync?.customerId !== customerId) return null;
      await this.auth.authorize(
        session,
        'users:read',
        { kind: 'district', customerId },
        correlationId,
      );
      return sync;
    } catch (error) {
      // A caller without users:read is left out of the users feed. Every other failure refuses.
      // The sync read denies that caller in the database, so both the read and the rule raise here.
      if (error instanceof ForbiddenException) return null;
      throw error;
    }
  }

  /** True when the caller can now open the users feed that this stream leaves out. */
  private async canOpenUsers(
    session: SessionResponse,
    customerId: string,
  ): Promise<boolean> {
    if (
      !userReadable(this.configuration.deployment?.phase, session, customerId)
    )
      return false;
    const sync = await this.users.sync(session);
    return sync?.customerId === customerId;
  }
}
