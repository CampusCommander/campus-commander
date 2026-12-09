import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  deviceByIdsSchema,
  deviceDomainRefreshSchema,
  deviceGroupQuerySchema,
  deviceQuerySchema,
  deviceSelectionChangeSchema,
  deviceSelectionKeySchema,
  deviceSelectionRefreshSchema,
  deviceSelectionResolveSchema,
  type DeviceSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { GoogleConnectionService } from '../auth/google-connection.service';
import { deviceFleetTimeZoneSchema } from './device-fleet-status';
import { deviceDescriptor } from './device-query';
import { EntityDomainRefresh } from '../entity-kit/entity-domain-refresh';
import { selectionRefreshStatus } from '../entity-kit/entity-selection-refresh';
import { DevicesService } from './devices.service';

const deviceIdSchema = z.string().min(1).max(128);

@Controller('api/devices')
@UseGuards(AuthGuard)
export class DevicesController {
  private readonly domainRefresh: EntityDomainRefresh<DeviceSyncState>;

  constructor(
    private readonly devices: DevicesService,
    private readonly auth: AuthService,
    connection: GoogleConnectionService,
  ) {
    this.domainRefresh = new EntityDomainRefresh<DeviceSyncState>(
      deviceDescriptor,
      {
        authorize: (session, customerId, correlationId) =>
          this.auth.authorize(
            session,
            'connection:diagnose',
            { kind: 'district', customerId },
            correlationId,
          ),
        requestSync: (session, current, correlationId) =>
          this.devices.requestSync(session, current, correlationId),
        checkHealth: (
          session,
          customerId,
          generation,
          capabilities,
          correlationId,
        ) =>
          connection.checkHealth(
            session,
            { customerId, generation, capabilities },
            correlationId,
          ),
      },
    );
  }

  /** Resolve the connected customer, then require devices:read for it. */
  private async current(request: AuthenticatedRequest) {
    return this.currentFor(request.session, request.correlationId);
  }

  private async currentFor(session: SessionResponse, correlationId: string) {
    const sync = await this.devices.sync(session);
    // The read check reads the coverage of the session, not a direct grant (S1 design 3.3).
    if (sync)
      await this.auth.authorizeCoverage(session, 'devices:read', correlationId);
    return sync;
  }

  @Get('sync')
  async sync(@Req() request: AuthenticatedRequest) {
    return {
      sync: await this.devices.scopedSync(
        request.session,
        await this.current(request),
      ),
    };
  }

  @Post('sync')
  async requestSync(@Req() request: AuthenticatedRequest) {
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return {
      sync: await this.devices.scopedSync(
        request.session,
        await this.devices.requestSync(
          request.session,
          current,
          request.correlationId,
        ),
      ),
    };
  }

  @Post('query')
  @HttpCode(200)
  async query(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = deviceQuerySchema.parse(body);
    await this.current(request);
    return {
      page: await this.devices.page(
        request.session,
        input,
        request.correlationId,
      ),
    };
  }

  @Post('groups')
  @HttpCode(200)
  async groups(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = deviceGroupQuerySchema.parse(body);
    await this.current(request);
    return { groups: await this.devices.groups(request.session, input) };
  }

  /** Rows that a refresh signal names. The client sends only the rows its grid holds (D7). */
  @Post('by-ids')
  @HttpCode(200)
  async byIds(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = deviceByIdsSchema.parse(body);
    await this.current(request);
    return {
      rows: await this.devices.rowsById(request.session, input.deviceIds),
    };
  }

  @Post('freshness')
  @HttpCode(200)
  async freshness(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = deviceQuerySchema.parse(body);
    await this.current(request);
    return {
      freshness: await this.devices.freshness(request.session, input),
    };
  }

  @Post('selection')
  @HttpCode(200)
  async selection(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const key = deviceSelectionKeySchema.parse(body);
    await this.current(request);
    return { selection: await this.devices.selection(request.session, key) };
  }

  @Post('selection/ops')
  @HttpCode(200)
  async changeSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = deviceSelectionChangeSchema.parse(body);
    await this.current(request);
    return {
      selection: await this.devices.changeSelection(
        request.session,
        { gridId: input.gridId, tabId: input.tabId },
        input.ops,
      ),
    };
  }

  @Post('selection/resolve')
  @HttpCode(200)
  async resolveSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = deviceSelectionResolveSchema.parse(body);
    await this.current(request);
    return {
      selected: await this.devices.resolveSelection(
        request.session,
        { gridId: input.gridId, tabId: input.tabId },
        input.rowIds,
        input.groupRoutes,
        input.predicates,
        input.by,
      ),
    };
  }

  /** Re-read the selected devices from Google. The get-by-IDs pipeline is unchanged. */
  @Post('selection/refresh')
  async refreshSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const key = deviceSelectionKeySchema.parse(body);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    const refresh = deviceSelectionRefreshSchema.parse(
      await this.devices.refreshSelection(
        request.session,
        current.customerId,
        key,
        request.correlationId,
      ),
    );
    // A fully claimed selection starts no job and answers 200.
    response.status(selectionRefreshStatus(refresh));
    return { refresh };
  }

  /** Run the full device sync, then re-read the domain details. */
  @Post('domain/refresh')
  async refreshDomain(@Req() request: AuthenticatedRequest) {
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    // The refresh takes the scope of one gated read (S1 design 3.3). A missing scope answers
    // the same 409 as a missing connection.
    const scope = await this.devices.readScope(request.session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    const refresh = deviceDomainRefreshSchema.parse(
      await this.domainRefresh.request(
        scope,
        request.session,
        current,
        request.correlationId,
      ),
    );
    return {
      refresh: {
        ...refresh,
        sync: await this.devices.scopedSync(request.session, refresh.sync),
      },
    };
  }

  @Get('org-units')
  async orgUnits(@Req() request: AuthenticatedRequest) {
    await this.current(request);
    return { orgUnits: await this.devices.orgUnits(request.session) };
  }

  /**
   * The Fleet Status device counts (design section 8.1). The zone is parsed before the gate, so a
   * bad zone runs no statement. The body is the DeviceFleetStatus object itself.
   */
  @Get('fleet-status')
  async fleetStatus(
    @Req() request: AuthenticatedRequest,
    @Query('timeZone') timeZone: unknown,
  ) {
    const zone = deviceFleetTimeZoneSchema.safeParse(timeZone);
    if (!zone.success)
      throw new BadRequestException({ reason: 'invalid-time-zone' });
    const sync = await this.current(request);
    return this.devices.fleetStatus(
      request.session,
      sync,
      zone.data,
      new Date(),
    );
  }

  @Get(':deviceId')
  async device(
    @Req() request: AuthenticatedRequest,
    @Param('deviceId') deviceId: string,
  ) {
    const id = deviceIdSchema.parse(deviceId);
    await this.current(request);
    return { device: await this.devices.device(request.session, id) };
  }
}
