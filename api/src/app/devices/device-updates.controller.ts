import {
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { deviceUpdateConfirmRequestSchema } from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { DirectorySync, readOrgUnitCache } from '../jobs/directory-sync';
import { JobStart } from '../jobs/job-start';
import { validateConfirmSchedule } from '../jobs/job-schedule-confirm';
import { requireDeviceUpdateActions } from './device-updates-actions';
import {
  DeviceOrgUnitTreeRoute,
  readOrgUnitTreeScope,
} from './device-org-unit-tree';
import { editPreviewInput, previewInput } from './device-updates';
import { DeviceUpdatesService } from './device-updates.service';
import { DeviceWriteAccessRoutes } from './device-write-access-routes';
import { DeviceWriteAccessService } from './device-write-access.service';
import { DevicesService } from './devices.service';

const previewIdSchema = z.uuid();
const targetsQuerySchema = z.strictObject({
  disposition: z
    .enum(['eligible', 'unchanged', 'excluded', 'conflict'])
    .optional(),
  // The cursor names the previous target: its device ordinal and its field position.
  cursor: z
    .string()
    .regex(/^\d{1,9}:\d{1,9}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

@Controller('api/devices/updates')
@UseGuards(AuthGuard)
export class DeviceUpdatesController {
  private readonly devices: DevicesService;
  private readonly updates: DeviceUpdatesService;
  private readonly auth: AuthService;
  private readonly writeAccess: DeviceWriteAccessRoutes;
  private readonly orgUnits: DeviceOrgUnitTreeRoute;

  constructor(
    devices: DevicesService,
    updates: DeviceUpdatesService,
    auth: AuthService,
    access: DeviceWriteAccessService,
    database: DatabaseService,
    cache: CacheService,
    jobStart: JobStart,
  ) {
    this.devices = devices;
    this.updates = updates;
    this.auth = auth;
    this.writeAccess = new DeviceWriteAccessRoutes(access);
    const directory = new DirectorySync({ database, cache, jobStart });
    this.orgUnits = new DeviceOrgUnitTreeRoute({
      connection: (session) => access.connection(session),
      authorize: (session, customerId, correlationId) =>
        requireDeviceUpdateActions(
          this.auth,
          session,
          customerId,
          correlationId,
        ),
      tree: (customerId) =>
        readOrgUnitCache({ connection: database.connection }, customerId),
      refresh: (session, customerId, correlationId, deadlineMilliseconds) =>
        directory.refresh(
          session,
          customerId,
          correlationId,
          deadlineMilliseconds,
        ),
      startStale: (session, customerId, correlationId) =>
        directory.startStale(session, customerId, correlationId),
      scope: (session, paths) =>
        readOrgUnitTreeScope(database.connection, session, paths),
    });
  }

  /** Resolve the connected customer, then require the read and both write actions for it. */
  private async current(request: AuthenticatedRequest) {
    const sync = await this.devices.sync(request.session);
    if (sync)
      await requireDeviceUpdateActions(
        this.auth,
        request.session,
        sync.customerId,
        request.correlationId,
      );
    return sync;
  }

  @Get('access')
  async access(@Req() request: AuthenticatedRequest) {
    return this.writeAccess.read(request.session, request.correlationId);
  }

  @Post('access/check')
  async accessCheck(@Req() request: AuthenticatedRequest) {
    return this.writeAccess.check(request.session, request.correlationId);
  }

  /** The organization unit tree of the connected customer (design section 6). */
  @Get('org-units')
  async orgUnitTree(@Req() request: AuthenticatedRequest) {
    return this.orgUnits.read(request.session, request.correlationId);
  }

  /**
   * A refused change names the field label and its limit (design section 1). The generic 400 body
   * of the error filter would hide that message, so `previewInput` answers the first issue.
   */
  @Post('previews')
  async preview(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = previewInput(body);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return this.updates.preview(
      request.session,
      current,
      input,
      request.correlationId,
    );
  }

  /**
   * One edit list, compared with the EntityCache rows (design 7.3 and 8). The read is a stored
   * read: a stale eligible target is flagged stale and starts a background `deviceSync` job. No
   * Google read runs here, so a failed preview leaves the draft with the client.
   */
  @Post('edit-previews')
  async editPreview(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = editPreviewInput(body);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return this.updates.editPreview(
      request.session,
      current,
      input,
      request.correlationId,
    );
  }

  @Get('previews/:previewId')
  async previewById(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
  ) {
    const id = previewIdSchema.parse(previewId);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return this.updates.previewById(request.session, id);
  }

  @Get('previews/:previewId/targets')
  async targets(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Query() query: unknown,
  ) {
    const id = previewIdSchema.parse(previewId);
    const page = targetsQuerySchema.parse(query);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return this.updates.targets(
      request.session,
      id,
      page.disposition,
      page.cursor,
      page.limit,
    );
  }

  @Post('previews/:previewId/confirm')
  async confirm(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = previewIdSchema.parse(previewId);
    if (typeof body === 'object' && body !== null && 'schedule' in body)
      validateConfirmSchedule((body as { schedule?: unknown }).schedule);
    const input = deviceUpdateConfirmRequestSchema.parse(body);
    // Ruling 2: the body check runs before the connection read and every SQL call.
    validateConfirmSchedule(input.schedule);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    const result = await this.updates.confirm(
      request.session,
      current,
      id,
      input,
    );
    if (result.existing) response.status(200);
    // The start of a new-model job ran inside the confirmation, after its commit (slice 6a scope
    // item 9). A replayed confirmation starts nothing.
    return result.receipt;
  }
}
