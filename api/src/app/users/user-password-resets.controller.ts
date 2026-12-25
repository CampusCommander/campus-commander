import {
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
import {
  userPasswordResetRequestSchema,
  type UserPasswordReset,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { UserPasswordResets } from './user-password-resets';

const requestIdSchema = z.uuid();

/** The password reset of one user (Users S4 design section 2). No route here takes a selection. */
@Controller('api/users/password-resets')
@UseGuards(AuthGuard)
export class UserPasswordResetsController {
  constructor(
    private readonly resets: UserPasswordResets,
    private readonly auth: AuthService,
  ) {}

  /** Reset the password of one user inside this request. The answer never holds the password. */
  @Post()
  @HttpCode(200)
  async reset(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<UserPasswordReset> {
    const change = userPasswordResetRequestSchema.parse(body);
    await this.auth.authorizeCoverage(
      request.session,
      'users:reset-password',
      request.correlationId,
    );
    return this.resets.reset(request.session, change, request.correlationId);
  }

  /**
   * The outcome of one reset, for the person who started it. It needs no permission, because a lost
   * right must not hide the result of a sent request.
   */
  @Get(':requestId')
  async outcome(
    @Req() request: AuthenticatedRequest,
    @Param('requestId') requestId: string,
  ): Promise<UserPasswordReset> {
    return this.resets.read(request.session, requestIdSchema.parse(requestId));
  }
}
