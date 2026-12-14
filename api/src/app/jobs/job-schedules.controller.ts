import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { jobDisplayIdSchema } from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { JobsService } from './jobs.service';
import { JobSchedulesService } from './job-schedules';

/** The write routes of Ruling 6 take no body. The edge holds the 4,096-byte cap. */
const emptyBodySchema = z.strictObject({});

/**
 * The schedule routes of Ruling 6. GET reads, and every write is a POST because the edge admits
 * only GET, HEAD, and POST (deployment/bootstrap/application-edge.mjs:299-302).
 *
 * The SQL writer decides each refusal, so no route calls `authorize` first: a person who cannot
 * see the job learns nothing about its schedule (Ruling 4, guard G3).
 */
@Controller('api/jobs')
@UseGuards(AuthGuard)
export class JobSchedulesController {
  constructor(
    private readonly schedules: JobSchedulesService,
    private readonly jobs: JobsService,
  ) {}

  @Get(':displayId/schedule')
  async read(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
  ) {
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.read(request.session, customerId, id),
    };
  }

  @Post(':displayId/schedule')
  @HttpCode(200)
  async create(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.create(
        request.session,
        customerId,
        id,
        body,
        request.correlationId,
      ),
    };
  }

  @Post(':displayId/schedule/change')
  @HttpCode(200)
  async change(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.change(
        request.session,
        customerId,
        id,
        body,
        request.correlationId,
      ),
    };
  }

  @Post(':displayId/schedule/pause')
  @HttpCode(200)
  async pause(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    emptyBodySchema.parse(body ?? {});
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.setEnabled(
        request.session,
        customerId,
        id,
        false,
        request.correlationId,
      ),
    };
  }

  @Post(':displayId/schedule/resume')
  @HttpCode(200)
  async resume(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    emptyBodySchema.parse(body ?? {});
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.setEnabled(
        request.session,
        customerId,
        id,
        true,
        request.correlationId,
      ),
    };
  }

  @Post(':displayId/schedule/delete')
  @HttpCode(200)
  async remove(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    emptyBodySchema.parse(body ?? {});
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.customer(request.session);
    return {
      schedule: await this.schedules.remove(
        request.session,
        customerId,
        id,
        request.correlationId,
      ),
    };
  }
}