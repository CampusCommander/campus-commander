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
import {
  streamEvents,
  streamFrame,
  type StreamFeed,
} from '../devices/device-events';
import { deviceDescriptor } from '../devices/device-query';
import { DevicesService } from '../devices/devices.service';
import {
  entityFeed,
  feedReadable,
  openFeed,
  type EntityOpenFeed,
} from '../entity-kit/entity-stream';
import { seesEveryJob } from '../jobs/job-visibility';
import { jobListener } from '../jobs/jobs.controller';
import { JobsService } from '../jobs/jobs.service';
import { userDescriptor } from '../users/user-query';
import { UsersService } from '../users/users.service';
import { recheckEventStream } from './events-stream';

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
    // The counters of the session that opens this stream decide the `access-changed` frame of a
    // later ping (S1 design 3.4 items 5 to 8). They read before the first feed opens.
    const opening = {
      permissionVersion: request.session.identity.permissionVersion,
      scopeRevision: request.session.identity.scopeRevision,
    };
    // The stream opens for a caller that reads Jobs, Devices, or Users (owner ruling 2026-12-13),
    // and for a caller with audit:read at platform scope (docs/workflows/audit.md). The refusal of
    // that read is this route's.
    const customerId = await this.streamCustomer(request.session);
    const everyJob = seesEveryJob(request.session);
    const device = await this.deviceFeed(
      request.session,
      customerId,
      request.correlationId,
    );
    // A session that sees every job (coverage all of jobs:read or jobs:manage, or audit:read at
    // platform scope) receives every failure.
    const deviceEveryJob = device
      ? this.devices.jobVisibility(request.session, customerId)
      : false;
    const user = await this.userFeed(
      request.session,
      customerId,
      request.correlationId,
    );
    const userEveryJob = user ? seesEveryJob(request.session) : false;
    const feeds: StreamFeed<StreamEvent>[] = [
      {
        listener: jobListener,
        forward: async (event, failed) => {
          if (failed || event.type !== 'job-changed') return null;
          if (everyJob) return { event };
          // The same predicate as every job read decides the event of another person's job,
          // asked by its job ID (design 3.8).
          const visible = await this.jobs.visible(
            request.session,
            customerId,
            event.jobId,
          );
          return visible ? { event } : null;
        },
      },
    ];
    // A caller without devices:read, or a customer without a sync, receives no device event. A
    // caller without users:read, or a customer without a user sync, receives no user event.
    // Each entity feed carries the only entity filter of the stream (Fix 3).
    if (device)
      feeds.push(
        entityFeed(deviceDescriptor, device.scope, {
          seesEveryJob: deviceEveryJob,
          visibleJob: (jobId) =>
            this.devices.visibleJob(request.session, customerId, jobId),
          sync: () => this.devices.sync(request.session),
          // One in-scope read per batch, and the in-scope count of a scoped feed (S1 design 3.4).
          inScope: (ids) =>
            this.devices.scopedIds(device.scope, customerId, ids),
          count: async (sync) => {
            const counted = await this.devices.scopedSync(
              request.session,
              sync,
            );
            // A gate that answers no row ends the stream through `fail`, so no count reaches it.
            if (!counted) throw new Error('The scoped sync read holds no row.');
            return counted;
          },
        }),
      );
    // A caller without users:read, or a customer without a user sync, receives no user event.
    if (user)
      feeds.push(
        entityFeed(userDescriptor, user.scope, {
          seesEveryJob: userEveryJob,
          visibleJob: (jobId) =>
            this.devices.visibleJob(request.session, customerId, jobId),
          sync: () => this.users.sync(request.session),
          inScope: (ids) => this.users.scopedIds(user.scope, customerId, ids),
          count: async (sync) => {
            const counted = await this.users.scopedSync(request.session, sync);
            if (!counted) throw new Error('The scoped sync read holds no row.');
            return counted;
          },
        }),
      );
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
          // The ping asks the same read as the route, so a Users reader or an Audit reader keeps
          // its stream open while its read holds and loses it after a revoke.
          jobs: { customer: (seen) => this.streamCustomer(seen) },
          cookie: request.headers.cookie,
          correlationId: request.correlationId,
          customerId,
          everyJob,
          opening,
          device: device
            ? {
                seesEveryJob: deviceEveryJob,
                // The ping compares the identity coverage with the coverage of the open feed.
                coverage: device.coverage,
                current: async (session) =>
                  (
                    await this.deviceFeed(
                      session,
                      customerId,
                      request.correlationId,
                    )
                  )?.sync ?? null,
                jobVisibility: (session, id) =>
                  this.devices.jobVisibility(session, id),
              }
            : null,
          users: user
            ? {
                seesEveryJob: userEveryJob,
                coverage: user.coverage,
                current: async (session) =>
                  (
                    await this.userFeed(
                      session,
                      customerId,
                      request.correlationId,
                    )
                  )?.sync ?? null,
                jobVisibility: (session) => seesEveryJob(session),
              }
            : null,
          canOpenDevice: (session) => this.canOpenDevice(session, customerId),
          canOpenUsers: (session) => this.canOpenUsers(session, customerId),
        });
        if (checked.session) request.session = checked.session;
        // A changed counter writes the frame that names the change, and the stream then ends so
        // the browser reloads the identity and its rows (S1 design 3.4 items 6 and 7, EC16).
        if (checked.accessChanged) {
          if (!response.writableEnded)
            response.write(streamFrame({ type: 'access-changed' }));
          return false;
        }
        return checked.allowed;
      },
    });
    if (!started && !response.headersSent)
      throw new ServiceUnavailableException({ reason: 'events-unavailable' });
  }

  /**
   * The customer of this stream: the Jobs read gate first, then the Users read gate for a caller
   * that reads users alone (owner ruling 2026-12-13), then the Audit read gate for a caller with
   * audit:read at platform scope (docs/workflows/audit.md, Permissions and failures). A caller
   * with none of the read actions receives the Jobs refusal. A read gate without a connection is
   * refused as connection-required.
   */
  private async streamCustomer(session: SessionResponse): Promise<string> {
    try {
      return await this.jobs.customer(session);
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      let sync: UserSyncState | null;
      try {
        sync = await this.users.sync(session);
      } catch (refusal) {
        if (!(refusal instanceof ForbiddenException)) throw refusal;
        // The Audit gate admits audit:read at platform scope; its refusal keeps the Jobs refusal.
        return await this.jobs.auditCustomer(session).catch((audit) => {
          if (audit instanceof ForbiddenException) throw error;
          throw audit;
        });
      }
      if (!sync)
        throw new ServiceUnavailableException({
          reason: 'connection-required',
        });
      return sync.customerId;
    }
  }

  /**
   * The open rule of the Devices stream for this caller: the customer has a sync, and the caller
   * holds devices:read for it. It reads null when the caller cannot open the device feed, and the
   * stream carries the job feed alone. The kit reads the sync first and then authorizes the read
   * action, so the denial of the protected sync read leaves the feed out before `authorize` runs.
   * Every other store failure refuses the stream. The ping of an open device feed asks the same
   * rule again.
   */
  private async deviceFeed(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<EntityOpenFeed<DeviceSyncState> | null> {
    return openFeed(
      deviceDescriptor,
      {
        sync: (seen) => this.devices.sync(seen),
        // The coverage of the read action replaces the district grant check (S1 design 3.4).
        authorize: (seen, action, customer, id) =>
          this.auth.authorizeCoverage(seen, action, id),
        scope: (seen) => this.devices.readScope(seen),
      },
      session,
      customerId,
      correlationId,
    );
  }

  /** True when the caller can now open the device feed that this stream leaves out. */
  private async canOpenDevice(
    session: SessionResponse,
    customerId: string,
  ): Promise<boolean> {
    if (
      !feedReadable(
        deviceDescriptor,
        this.configuration.deployment?.phase,
        session,
        customerId,
      )
    )
      return false;
    const sync = await this.devices.sync(session);
    return sync?.customerId === customerId;
  }

  /**
   * The open rule of the users feed for this caller: the customer has a user sync, and the caller
   * holds users:read for it. It reads null when the caller cannot open the users feed, and the
   * stream carries no user event. The kit reads the sync first and then authorizes the read action,
   * so the denial of the protected sync read leaves the feed out before `authorize` runs. Every
   * other store failure refuses the stream. The ping of an open users feed asks the same rule
   * again.
   */
  private async userFeed(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<EntityOpenFeed<UserSyncState> | null> {
    return openFeed(
      userDescriptor,
      {
        sync: (seen) => this.users.sync(seen),
        // The coverage of the read action replaces the district grant check (S1 design 3.4).
        authorize: (seen, action, customer, id) =>
          this.auth.authorizeCoverage(seen, action, id),
        scope: (seen) => this.users.readScope(seen),
      },
      session,
      customerId,
      correlationId,
    );
  }

  /** True when the caller can now open the users feed that this stream leaves out. */
  private async canOpenUsers(
    session: SessionResponse,
    customerId: string,
  ): Promise<boolean> {
    if (
      !feedReadable(
        userDescriptor,
        this.configuration.deployment?.phase,
        session,
        customerId,
      )
    )
      return false;
    const sync = await this.users.sync(session);
    return sync?.customerId === customerId;
  }
}
