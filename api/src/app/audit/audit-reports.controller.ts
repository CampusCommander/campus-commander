import {
  Body,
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
  auditReportStartRequestSchema,
  type AuditReportReceipt,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuditReportsService, reportExecutionNumber } from './audit-reports';

/**
 * The change report routes (audit technical design section 8 and section 11 card 14): start one
 * report job for one entity, and stream the report file of one execution as a JSON attachment.
 */
@Controller('api/audit/reports')
@UseGuards(AuthGuard)
export class AuditReportsController {
  constructor(private readonly reports: AuditReportsService) {}

  /** Start the report job of one device or user. */
  @Post()
  async start(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<AuditReportReceipt> {
    const input = auditReportStartRequestSchema.parse(body);
    return this.reports.start(request.session, input, request.correlationId);
  }

  /** Stream the report file of the latest or the named execution as a JSON attachment. */
  @Get(':displayId/file')
  async file(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query('execution') execution: unknown,
    @Res() response: Response,
  ): Promise<void> {
    const number = reportExecutionNumber(execution);
    const file = await this.reports.file(
      request.session,
      displayId,
      number,
    );
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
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