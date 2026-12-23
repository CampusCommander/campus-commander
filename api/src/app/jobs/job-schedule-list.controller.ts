import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  jobScheduleListQuerySchema,
  scheduleDisplayIdSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { JobScheduleReads } from './job-schedule-reads';
import { JobSchedulesService } from './job-schedules';

/**
 * The schedule list and the read by schedule ID of slice 11c1 (Rulings 1, 2, 6). The customer
 * lookup checks the session principal only, and every query applies the job visibility rule, so
 * a person without a Jobs permission lists its own schedules alone.
 */
@Controller('api/job-schedules')
@UseGuards(AuthGuard)
export class JobScheduleListController {
  constructor(
    private readonly schedules: JobSchedulesService,
    private readonly reads: JobScheduleReads,
  ) {}

  @Get()
  async list(@Req() request: AuthenticatedRequest, @Query() query: unknown) {
    const input = jobScheduleListQuerySchema.parse(query);
    const customerId = await this.schedules.customer(
      request.session as SessionResponse,
    );
    return await this.reads.list(request.session, customerId, input);
  }

  @Get(':scheduleDisplayId')
  async read(
    @Req() request: AuthenticatedRequest,
    @Param('scheduleDisplayId') scheduleDisplayId: string,
  ) {
    const parsed = scheduleDisplayIdSchema.safeParse(scheduleDisplayId);
    if (!parsed.success)
      throw new NotFoundException({ error: 'schedule-not-found' });
    const customerId = await this.schedules.customer(
      request.session as SessionResponse,
    );
    return {
      schedule: await this.reads.readByScheduleId(
        request.session,
        customerId,
        parsed.data,
      ),
    };
  }
}
