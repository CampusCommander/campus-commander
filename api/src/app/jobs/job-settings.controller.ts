import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { jobSettingsWriteSchema } from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { JobService } from './job-service';
import { JobSettingsService } from './job-settings.service';

/**
 * The job settings routes of addendum section 2.4 (card B8). The read and the receipt need
 * `job-settings:read`. The save needs `job-settings:manage` at the district scope of the customer.
 * The prefix stays outside `api/jobs`, so it cannot collide with the `:displayId` route.
 */
@Controller('api/job-settings')
@UseGuards(AuthGuard)
export class JobSettingsController {
  constructor(
    private readonly settings: JobSettingsService,
    private readonly auth: AuthService,
    private readonly jobs: JobService,
  ) {}

  @Get()
  async read(@Req() request: AuthenticatedRequest) {
    return this.settings.read(request.session);
  }

  @Get('receipts/:requestId')
  receipt(
    @Req() request: AuthenticatedRequest,
    @Param('requestId') requestId: string,
  ) {
    return this.settings.receipt(request.session, z.uuid().parse(requestId));
  }

  @Post()
  async save(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = jobSettingsWriteSchema.parse(body);
    await this.auth.authorize(
      request.session,
      'job-settings:manage',
      { kind: 'district', customerId: input.customerId },
      request.correlationId,
    );
    const receipt = await this.settings.save(
      request.session,
      input,
      request.correlationId,
    );
    // Section 4.1: a settings change applies at the next dispatcher pass. A failed pass does not
    // fail the save.
    await this.jobs.dispatchBatches(input.customerId).catch(() => undefined);
    return receipt;
  }
}
