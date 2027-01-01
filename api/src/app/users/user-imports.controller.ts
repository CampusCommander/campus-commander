import {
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
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  userImportExecuteRequestSchema,
  userImportPlanCancelRequestSchema,
  userImportRevalidateRequestSchema,
  userImportReportQuerySchema,
  userImportUploadQuerySchema,
  type AssetAction,
  type UserImportExecuteAnswer,
  type UserImportPlanCancelAnswer,
  type UserImportReceipt,
  type UserImportReport,
  type UserSyncState,
} from '@campus/application-contracts';
import {
  AcceptBody,
  AuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import {
  USER_IMPORT_ACTIONS,
  USER_IMPORT_DOWNLOAD_ACTIONS,
  UserImports,
} from './user-imports';
import { UserImportExecute } from './user-import-execute';
import { UsersService } from './users.service';

/**
 * The import routes of the user export and import workflow (user export and import design sections
 * 4, 5, and 10; cards S5-B7 and S5-B8). The upload takes the raw file as `text/csv`. Every other
 * route takes JSON, because `AuthGuard` refuses any other body type. Execute opens the write to
 * Google through the change job.
 */
@Controller('api/users/imports')
@UseGuards(AuthGuard)
export class UserImportsController {
  constructor(
    private readonly users: UsersService,
    private readonly imports: UserImports,
    private readonly executeFlow: UserImportExecute,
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

  /**
   * Stream the uploaded file as `text/csv` (scope item 1). The route names its body type, so the
   * guard passes the raw file and refuses a JSON body here. The store receives the request stream
   * itself, so no buffer holds the file. The categories read stands before the job row.
   */
  @Post()
  @AcceptBody('text/csv')
  async upload(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
  ): Promise<UserImportReceipt> {
    const input = userImportUploadQuerySchema.parse(query);
    const current = await this.current(request, USER_IMPORT_ACTIONS);
    const categories = await this.users.attributeCategories(request.session);
    return await this.imports.upload(
      request.session,
      current,
      input,
      categories,
      request,
      request.correlationId,
    );
  }

  /** One view and page of the report of a completed validation (scope item 2). */
  @Get(':displayId/report')
  async report(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ): Promise<UserImportReport> {
    const input = userImportReportQuerySchema.parse(query);
    const current = await this.current(request, USER_IMPORT_DOWNLOAD_ACTIONS);
    return await this.imports.report(
      request.session,
      current,
      displayId,
      input,
    );
  }

  /** Stream the rejected rows as a CSV attachment (scope item 3). */
  @Get(':displayId/rejected')
  async rejected(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Res() response: Response,
  ): Promise<void> {
    const current = await this.current(request, USER_IMPORT_DOWNLOAD_ACTIONS);
    const file = await this.imports.rejected(
      request.session,
      current,
      displayId,
    );
    response.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${file.name}"`,
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    // The answer has started, so a failed read can only end the transfer.
    await pipeline(Readable.from(file.chunks), response).catch(() =>
      response.destroy(),
    );
  }

  /** Cancel the open plan of the requester (scope item 4). Nothing runs. */
  @Post(':displayId/cancel')
  async cancel(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ): Promise<UserImportPlanCancelAnswer> {
    const input = userImportPlanCancelRequestSchema.parse(body);
    const current = await this.current(request, USER_IMPORT_ACTIONS);
    return await this.imports.cancel(
      request.session,
      current,
      displayId,
      input,
    );
  }

  /** Validate the stored upload of a named job again (scope item 5). */
  @Post(':displayId/revalidate')
  async revalidate(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ): Promise<UserImportReceipt> {
    userImportRevalidateRequestSchema.parse(body);
    const current = await this.current(request, USER_IMPORT_ACTIONS);
    return await this.imports.revalidate(
      request.session,
      current,
      displayId,
      () => this.users.attributeCategories(request.session),
      request.correlationId,
    );
  }

  /** Execute the validated plan of a named validation job (card S5-B8 scope item 1). */
  @Post(':displayId/execute')
  @HttpCode(200)
  async execute(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ): Promise<UserImportExecuteAnswer> {
    const input = userImportExecuteRequestSchema.parse(body);
    const current = await this.current(request, USER_IMPORT_ACTIONS);
    return await this.executeFlow.execute(
      request.session,
      current,
      displayId,
      input,
      request.correlationId,
    );
  }
}
