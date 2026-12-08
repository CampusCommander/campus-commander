import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  accessAssignmentQuerySchema,
  createAccessAssignmentSchema,
  createAccessRoleSchema,
  createOrgUnitCollectionSchema,
  deleteAccessAssignmentSchema,
  deleteAccessDefinitionSchema,
  saveAccessRoleSchema,
  saveOrgUnitCollectionSchema,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import type { ConfigurationService } from '../configuration/configuration.service';
import { AccessService } from './access.service';
import { OrgUnitRefresh } from './org-unit-refresh';

/** The refresh body of Scope item 6: the empty strict object. */
const refreshBodySchema = z.strictObject({});

/**
 * The access routes of S1-B5 (S1 design 3.8, 3.10). Every route answers JSON under AuthGuard.
 * Each route checks its grant in the controller before its first statement, then parses its path,
 * its query, and its body, and then calls the service. Every write is a POST.
 */
@Controller('api/access')
@UseGuards(AuthGuard)
export class AccessController {
  constructor(
    private readonly access: AccessService,
    private readonly refresh: OrgUnitRefresh,
    private readonly auth: AuthService,
    private readonly configuration: ConfigurationService,
  ) {}

  /** A phase other than 3 answers 404, before the grant check and before any statement. */
  private phase() {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
  }

  private read(request: AuthenticatedRequest) {
    return this.auth.authorize(
      request.session,
      'platform-users:read',
      { kind: 'platform' },
      request.correlationId,
    );
  }

  private manage(request: AuthenticatedRequest) {
    return this.auth.authorize(
      request.session,
      'platform-users:manage',
      { kind: 'platform' },
      request.correlationId,
    );
  }

  @Get('me')
  async me(@Req() request: AuthenticatedRequest) {
    this.phase();
    return this.access.me(request.session);
  }

  @Get('permissions')
  async permissions(@Req() request: AuthenticatedRequest) {
    this.phase();
    await this.read(request);
    return this.access.permissions();
  }

  @Get('roles')
  async roles(@Req() request: AuthenticatedRequest) {
    this.phase();
    await this.read(request);
    return this.access.roles();
  }

  @Get('roles/:roleId')
  async role(
    @Req() request: AuthenticatedRequest,
    @Param('roleId') roleId: string,
  ) {
    this.phase();
    await this.read(request);
    return this.access.role(z.uuid().parse(roleId));
  }

  @Post('roles')
  async createRole(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.createRole(
      request.session,
      createAccessRoleSchema.parse(body),
      request.correlationId,
    );
  }

  @Post('roles/:roleId')
  @HttpCode(200)
  async saveRole(
    @Req() request: AuthenticatedRequest,
    @Param('roleId') roleId: string,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.saveRole(
      request.session,
      z.uuid().parse(roleId),
      saveAccessRoleSchema.parse(body),
      request.correlationId,
    );
  }

  @Post('roles/:roleId/delete')
  @HttpCode(200)
  async deleteRole(
    @Req() request: AuthenticatedRequest,
    @Param('roleId') roleId: string,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.deleteRole(
      request.session,
      z.uuid().parse(roleId),
      deleteAccessDefinitionSchema.parse(body),
      request.correlationId,
    );
  }

  @Get('org-units')
  async orgUnits(@Req() request: AuthenticatedRequest) {
    this.phase();
    await this.read(request);
    return this.access.orgUnits(request.session);
  }

  @Post('org-units/refresh')
  @HttpCode(200)
  async refreshOrgUnits(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    refreshBodySchema.parse(body);
    return this.refresh.refresh(request.session, request.correlationId);
  }

  @Get('collections')
  async collections(@Req() request: AuthenticatedRequest) {
    this.phase();
    await this.read(request);
    return this.access.collections();
  }

  @Get('collections/:collectionId')
  async collection(
    @Req() request: AuthenticatedRequest,
    @Param('collectionId') collectionId: string,
  ) {
    this.phase();
    await this.read(request);
    return this.access.collection(z.uuid().parse(collectionId));
  }

  @Post('collections')
  async createCollection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.createCollection(
      request.session,
      createOrgUnitCollectionSchema.parse(body),
      request.correlationId,
    );
  }

  @Post('collections/:collectionId')
  @HttpCode(200)
  async saveCollection(
    @Req() request: AuthenticatedRequest,
    @Param('collectionId') collectionId: string,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.saveCollection(
      request.session,
      z.uuid().parse(collectionId),
      saveOrgUnitCollectionSchema.parse(body),
      request.correlationId,
    );
  }

  @Post('collections/:collectionId/delete')
  @HttpCode(200)
  async deleteCollection(
    @Req() request: AuthenticatedRequest,
    @Param('collectionId') collectionId: string,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.deleteCollection(
      request.session,
      z.uuid().parse(collectionId),
      deleteAccessDefinitionSchema.parse(body),
      request.correlationId,
    );
  }

  @Get('assignments')
  async assignments(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
  ) {
    this.phase();
    await this.read(request);
    return this.access.assignments(accessAssignmentQuerySchema.parse(query));
  }

  @Post('assignments')
  async createAssignment(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    return this.access.createAssignment(
      request.session,
      createAccessAssignmentSchema.parse(body),
      request.correlationId,
    );
  }

  @Post('assignments/:assignmentId/delete')
  @HttpCode(200)
  async deleteAssignment(
    @Req() request: AuthenticatedRequest,
    @Param('assignmentId') assignmentId: string,
    @Body() body: unknown,
  ) {
    this.phase();
    await this.manage(request);
    deleteAccessAssignmentSchema.parse(body);
    return this.access.deleteAssignment(
      request.session,
      z.uuid().parse(assignmentId),
      request.correlationId,
    );
  }
}
