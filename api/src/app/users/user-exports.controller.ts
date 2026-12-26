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
import {
  userExportRequestSchema,
  type AssetAction,
  type UserExportReceipt,
  type UserSyncState,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import {
  USER_EXPORT_ACTIONS,
  USER_EXPORT_FILE_ACTIONS,
  UserExports,
} from './user-exports';
import { UsersService } from './users.service';

/**
 * The export routes of the user export and import workflow
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 4, 5, and 10; card
 * S5-B5).
 */
@Controller('api/users/exports')
@UseGuards(AuthGuard)
export class UserExportsController {
  constructor(
    private readonly users: UsersService,
    private readonly exports: UserExports,
    private readonly auth: AuthService,
  ) {}

  /**
   * Resolve the connected customer, then run one coverage check per action in order. The first
   * refusal stops the request, and the route reads no direct grant.
   */
  private async current(
    request: AuthenticatedRequest,
    actions: readonly AssetAction[],
  ): Promise<UserSyncState> {
    const sync = await this.users.sync(request.session);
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
  ): Promise<UserExportReceipt> {
    // The body check runs before the connection read and every SQL call.
    const input = userExportRequestSchema.parse(body);
    const current = await this.current(request, USER_EXPORT_ACTIONS);
    // The selection reads under the caller's read scope, so a gated read without a row refuses
    // before any selection statement.
    const scope = await this.users.readScope(request.session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    return await this.exports.request(
      request.session,
      current,
      scope,
      input,
      request.correlationId,
    );
  }

  /**
   * Stream the published file as an attachment (design sections 4 and 10). The download name comes
   * from the job, so a browser saves the file under the name that the job page shows.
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
      // The optional query names an earlier execution. Another value names no execution, so the
      // route answers the body refusal of the export.
      if (!/^[1-9]\d{0,8}$/.test(execution))
        throw new BadRequestException({ reason: 'invalid-export' });
      number = Number(execution);
    }
    const current = await this.current(request, USER_EXPORT_FILE_ACTIONS);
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
