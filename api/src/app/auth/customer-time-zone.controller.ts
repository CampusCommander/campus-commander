import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { customerTimeZoneWriteSchema } from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from './auth.guard';
import { CustomerTimeZoneService } from './customer-time-zone.service';

/**
 * The time zone routes of design 12 Q5. The read takes `customer:read`, and the write takes a
 * platform administrator; both rules sit in the SQL functions, as the customer settings rules do.
 */
@Controller('api/customer')
@UseGuards(AuthGuard)
export class CustomerTimeZoneController {
  constructor(private readonly timeZone: CustomerTimeZoneService) {}

  @Get('time-zone')
  async read(@Req() request: AuthenticatedRequest) {
    return { timeZone: await this.timeZone.read(request.session) };
  }

  @Post('time-zone')
  async save(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const parsed = customerTimeZoneWriteSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException({ error: 'invalid-time-zone' });
    return this.timeZone.save(
      request.session,
      parsed.data,
      request.correlationId,
    );
  }
}
