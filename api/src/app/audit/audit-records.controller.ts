import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import {
  auditPeopleQuerySchema,
  auditRecordsQuerySchema,
  AuditRecordsService,
} from './audit-records';

@Controller('api/audit')
@UseGuards(AuthGuard)
export class AuditRecordsController {
  constructor(private readonly audit: AuditRecordsService) {}

  @Get('records')
  async records(@Req() request: AuthenticatedRequest, @Query() query: unknown) {
    const input = auditRecordsQuerySchema.parse(query);
    return this.audit.records(request.session, input);
  }

  /** The people read of the Job owner filter. */
  @Get('people')
  async people(@Req() request: AuthenticatedRequest, @Query() query: unknown) {
    const input = auditPeopleQuerySchema.parse(query);
    return this.audit.people(request.session, input);
  }
}
