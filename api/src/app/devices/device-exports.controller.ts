import {
  BadRequestException,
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
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  AssetAction,
  DeviceExportReceipt,
  DeviceSyncState,
} from '@campus/application-contracts';
import { validateConfirmSchedule } from '../jobs/job-schedule-confirm';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import {
  DEVICE_EXPORT_ACTIONS,
  DEVICE_EXPORT_FILE_ACTIONS,
  deviceExportInput,
} from './device-exports';
import { DeviceExportsService } from './device-exports.service';
import { DevicesService } from './devices.service';

/**
 * The export routes of the device export and import workflow
 * (`docs/superpowers/specs/2026-10-28-device-export-import-design.md`, sections 1, 4, and 5).
 */
@Controller('api/devices/exports')
@UseGuards(AuthGuard)
export class DeviceExportsController {
  constructor(
    private readonly devices: DevicesService,
    private readonly exports: DeviceExportsService,
    private readonly auth: AuthService,
  ) {}

  /**
   * Resolve the connected customer, then run one coverage check per action in order (S1 design 3.3).
   * The first refusal stops the request, and the route reads no direct grant.
   */
  private async current(
    request: AuthenticatedRequest,
    actions: readonly AssetAction[],
  ): Promise<DeviceSyncState> {
    const sync = await this.devices.sync(request.session);
    if (!sync) throw new ConflictException({ reason: 'connection-required' });
    for (const action of actions)
      await this.auth.authorizeCoverage(
        request.session,
        action,
        request.correlationId,
      );
    return sync;
  }

  @Post()
  async create(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response?: Response,
  ): Promise<DeviceExportReceipt> {
    const input = deviceExportInput(body);
    // Ruling 2: the body check runs before the connection read and every SQL call.
    validateConfirmSchedule(input.schedule);
    const current = await this.current(request, DEVICE_EXPORT_ACTIONS);
    // The selection reads under the caller's read scope, so a gated read without a row refuses
    // before any selection statement (S1 design 3.3, EC11).
    const scope = await this.devices.readScope(request.session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    const result = await this.exports.request(
      request.session,
      current,
      scope,
      input,
      request.correlationId,
      request.headers.cookie,
    );
    if (result.existing) response?.status(200);
    return result.receipt;
  }

  /**
   * Stream the published file as an attachment (design section 4). The download name comes from the
   * job, so a browser saves the file under the name that the job page shows.
   */
  @Get(':displayId/file')
  async file(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query('execution') execution: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    let number: number | undefined;
    if (execution !== undefined) {
      // The optional query names an earlier execution (design 5.7, Q14). Another value names no
      // execution, so the route answers the body refusal of the export.
      if (!/^[1-9]\d{0,8}$/.test(execution))
        throw new BadRequestException({ reason: 'invalid-export' });
      number = Number(execution);
    }
    const current = await this.current(request, DEVICE_EXPORT_FILE_ACTIONS);
    const file = await this.exports.file(
      request.session,
      current,
      displayId,
      number,
    );
    response.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${file.name}"`,
      'content-length': String(file.sizeBytes),
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    // The answer has started, so a failed read can only end the transfer.
    await pipeline(Readable.from(file.stream), response).catch(() =>
      response.destroy(),
    );
  }
}
