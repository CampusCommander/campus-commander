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
import { z } from 'zod';
import {
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  userAccountTargetViewSchema,
  userAttributeCategoryPlanConfirmRequestSchema,
  userAttributeCategoryPlanRequestSchema,
  userAttributeDispositionSchema,
  userAttributeEditPreviewRequestShapeSchema,
  userAttributePreviewConfirmRequestSchema,
  userAttributePreviewRequestShapeSchema,
  userByIdsSchema,
  userDomainRefreshSchema,
  userQuerySchema,
  userSelectionChangeSchema,
  userSelectionKeySchema,
  userSelectionResolveSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import {
  parseTargetsCursor,
  USER_ATTRIBUTE_TARGETS_LIMIT,
} from './user-attribute-previews';
import { selectionRefreshStatus } from '../entity-kit/entity-selection-refresh';
import { UsersService } from './users.service';

const userIdSchema = z.string().min(1).max(128);
const planIdSchema = z.uuid().transform((value) => value.toLowerCase());
const previewIdSchema = z.uuid();
/** The file store names an account preview by a lower-case UUID of version 4. */
const accountPreviewIdSchema = z
  .uuidv4()
  .transform((value) => value.toLowerCase());
/** The rows page of B section 10: a disposition filter, a cursor, and 1 to 1,000 rows. */
const previewTargetsQuerySchema = z.strictObject({
  disposition: userAttributeDispositionSchema.optional(),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(USER_ATTRIBUTE_TARGETS_LIMIT)
    .optional(),
});
/** The rows page of an account preview. The cursor is the position of its first row. */
const accountTargetsQuerySchema = z.strictObject({
  view: userAccountTargetViewSchema.default('all'),
  cursor: z
    .string()
    .regex(/^\d{1,5}$/)
    .default('0'),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});
/** One preview request: a selection key with changes, or an edit list. The keys do not overlap. */
const previewRequestSchema = z.union([
  userAttributePreviewRequestShapeSchema,
  userAttributeEditPreviewRequestShapeSchema,
]);

@Controller('api/users')
@UseGuards(AuthGuard)
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
  ) {}

  /** Resolve the connected customer, then require users:read for it. */
  private async current(request: AuthenticatedRequest) {
    return this.currentFor(request.session, request.correlationId);
  }

  private async currentFor(session: SessionResponse, correlationId: string) {
    const sync = await this.users.sync(session);
    // The read check reads the coverage of the session, not a direct grant (S1 design 3.3).
    if (sync)
      await this.auth.authorizeCoverage(session, 'users:read', correlationId);
    return sync;
  }

  @Get('sync')
  async sync(@Req() request: AuthenticatedRequest) {
    return {
      sync: await this.users.scopedSync(
        request.session,
        await this.current(request),
      ),
    };
  }

  /** Refresh Users: start one full user sync. */
  @Post('sync')
  async requestSync(@Req() request: AuthenticatedRequest) {
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    return {
      sync: await this.users.scopedSync(
        request.session,
        await this.users.requestSync(
          request.session,
          current,
          request.correlationId,
        ),
      ),
    };
  }

  @Post('query')
  @HttpCode(200)
  async query(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = userQuerySchema.parse(body);
    await this.current(request);
    return {
      page: await this.users.page(
        request.session,
        input,
        request.correlationId,
      ),
    };
  }

  /** Rows that a refresh signal names. The client sends only the rows its grid holds (D7). */
  @Post('by-ids')
  @HttpCode(200)
  async byIds(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = userByIdsSchema.parse(body);
    await this.current(request);
    return {
      rows: await this.users.rowsById(request.session, input.userIds),
    };
  }

  @Post('freshness')
  @HttpCode(200)
  async freshness(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = userQuerySchema.parse(body);
    await this.current(request);
    return {
      freshness: await this.users.freshness(request.session, input),
    };
  }

  @Post('selection')
  @HttpCode(200)
  async selection(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const key = userSelectionKeySchema.parse(body);
    await this.current(request);
    return { selection: await this.users.selection(request.session, key) };
  }

  @Post('selection/ops')
  @HttpCode(200)
  async changeSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = userSelectionChangeSchema.parse(body);
    await this.current(request);
    return {
      selection: await this.users.changeSelection(
        request.session,
        { gridId: input.gridId, tabId: input.tabId },
        input.ops,
      ),
    };
  }

  @Post('selection/resolve')
  @HttpCode(200)
  async resolveSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = userSelectionResolveSchema.parse(body);
    await this.current(request);
    return {
      selected: await this.users.resolveSelection(
        request.session,
        { gridId: input.gridId, tabId: input.tabId },
        input.rowIds,
      ),
    };
  }

  /** Re-read the selected users from Google. */
  @Post('selection/refresh')
  async refreshSelection(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const key = userSelectionKeySchema.parse(body);
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    const refresh = await this.users.refreshSelection(
      request.session,
      current.customerId,
      key,
      request.correlationId,
    );
    // A fully claimed selection starts no job and answers 200.
    response.status(selectionRefreshStatus(refresh));
    return { refresh };
  }

  /** Run the full user sync, then read the domain details again. */
  @Post('domain/refresh')
  async refreshDomain(@Req() request: AuthenticatedRequest) {
    const current = await this.current(request);
    if (!current)
      throw new ConflictException({ reason: 'connection-required' });
    // The refresh takes the scope of one gated read (S1 design 3.3). A missing scope answers
    // the same 409 as a missing connection.
    const scope = await this.users.readScope(request.session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    const refresh = userDomainRefreshSchema.parse(
      await this.users.domainRefresh.request(
        scope,
        request.session,
        current,
        request.correlationId,
      ),
    );
    return {
      refresh: {
        ...refresh,
        sync: await this.users.scopedSync(request.session, refresh.sync),
      },
    };
  }

  @Get('org-units')
  async orgUnits(@Req() request: AuthenticatedRequest) {
    await this.current(request);
    return { orgUnits: await this.users.orgUnits(request.session) };
  }

  /**
   * The Fleet Status user counts (design section 8.1). The body is the UserFleetStatus object
   * itself. The route takes no query parameter.
   */
  @Get('fleet-status')
  async fleetStatus(@Req() request: AuthenticatedRequest) {
    const sync = await this.current(request);
    return this.users.fleetStatus(request.session, sync, new Date());
  }

  /** The category read of B section 10 row 1, by the cache rules of B section 9. */
  @Get('attribute-categories')
  async attributeCategories(@Req() request: AuthenticatedRequest) {
    await this.current(request);
    return this.users.attributeCategories(request.session);
  }

  /** Read the categories from Google now (B section 9). */
  @Post('attribute-categories/refresh')
  async refreshAttributeCategories(@Req() request: AuthenticatedRequest) {
    await this.current(request);
    return this.users.refreshAttributeCategories(request.session);
  }

  /**
   * B section 10: freeze one editor save. The plan re-reads the category cache before it stores, so
   * a changed `etag` answers 412 `category-changed`.
   */
  @Post('attribute-categories/plans')
  async createAttributeCategoryPlan(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = userAttributeCategoryPlanRequestSchema.parse(body);
    return this.users.createUserCategoryPlan(
      request.session,
      input,
      request.correlationId,
    );
  }

  /** B section 10: the plan, to its creator only. */
  @Get('attribute-categories/plans/:planId')
  async attributeCategoryPlan(
    @Req() request: AuthenticatedRequest,
    @Param('planId') planId: string,
  ) {
    const id = planIdSchema.parse(planId);
    return this.users.userCategoryPlan(
      request.session,
      id,
      request.correlationId,
    );
  }

  /**
   * B section 10: confirm one plan. A first confirm answers 201 with the `CAT-` receipt, and a
   * repeated confirm answers the same receipt with 200.
   */
  @Post('attribute-categories/plans/:planId/confirm')
  async confirmAttributeCategoryPlan(
    @Req() request: AuthenticatedRequest,
    @Param('planId') planId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = planIdSchema.parse(planId);
    const input = userAttributeCategoryPlanConfirmRequestSchema.parse(body);
    const result = await this.users.confirmUserCategoryPlan(
      request.session,
      id,
      input,
      request.correlationId,
    );
    if (result.existing) response.status(200);
    return result.receipt;
  }

  /**
   * B section 10: freeze one value preview from a selection key with changes, or from an edit
   * list. The selection needs `users:write` and `users:bulk-actions`; the edit list needs
   * `users:write`.
   */
  @Post('attribute-previews')
  async createAttributePreview(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = previewRequestSchema.parse(body);
    return this.users.createUserAttributePreview(
      request.session,
      input,
      request.correlationId,
    );
  }

  /** B section 10: the summary of one value preview, to its creator only. */
  @Get('attribute-previews/:previewId')
  async attributePreview(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
  ) {
    const id = previewIdSchema.parse(previewId);
    return this.users.userAttributePreview(
      request.session,
      id,
      request.correlationId,
    );
  }

  /** B section 10: one page of the frozen rows, to its creator only. */
  @Get('attribute-previews/:previewId/targets')
  async attributePreviewTargets(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Query() query: unknown,
  ) {
    const id = previewIdSchema.parse(previewId);
    const page = previewTargetsQuerySchema.parse(query);
    return this.users.userAttributePreviewTargets(
      request.session,
      id,
      page.disposition ?? null,
      page.cursor === undefined ? null : parseTargetsCursor(page.cursor),
      page.limit ?? 100,
      request.correlationId,
    );
  }

  /**
   * B section 10: confirm one value preview. A first confirm answers 201 with the `UAT-` receipt,
   * and a repeated confirm answers the same receipt with 200.
   */
  @Post('attribute-previews/:previewId/confirm')
  async confirmAttributePreview(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = previewIdSchema.parse(previewId);
    const input = userAttributePreviewConfirmRequestSchema.parse(body);
    const result = await this.users.confirmUserAttributePreview(
      request.session,
      id,
      input,
      request.correlationId,
    );
    if (result.existing) response.status(200);
    return result.receipt;
  }

  /** Freeze one account action for the selection of one tab or for one user (S4 design section 2). */
  @Post('account-previews')
  async createAccountPreview(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const input = userAccountPreviewRequestSchema.parse(body);
    return this.users.accounts.preview(
      request.session,
      input,
      request.correlationId,
    );
  }

  /** The counts and the digest of one account preview, to its creator only. */
  @Get('account-previews/:previewId')
  async accountPreview(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
  ) {
    return this.users.accounts.byId(
      request.session,
      accountPreviewIdSchema.parse(previewId),
      request.correlationId,
    );
  }

  /** One page of the frozen rows of an account preview, to its creator only. */
  @Get('account-previews/:previewId/targets')
  async accountPreviewTargets(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Query() query: unknown,
  ) {
    const id = accountPreviewIdSchema.parse(previewId);
    const { view, cursor, limit } = accountTargetsQuerySchema.parse(query);
    return this.users.accounts.targets(
      request.session,
      id,
      { view, start: Number(cursor), limit },
      request.correlationId,
    );
  }

  /**
   * Confirm one account preview. A first confirm answers 201 with the `UAC-` receipt, and a
   * repeated confirm answers the same receipt with 200.
   */
  @Post('account-previews/:previewId/confirm')
  async confirmAccountPreview(
    @Req() request: AuthenticatedRequest,
    @Param('previewId') previewId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = accountPreviewIdSchema.parse(previewId);
    const input = userAccountPreviewConfirmRequestSchema.parse(body);
    const result = await this.users.accounts.confirm(
      request.session,
      id,
      input,
      request.correlationId,
    );
    if (result.existing) response.status(200);
    return result.receipt;
  }

  /** The destination picker of Move to OU. It needs no device permission. */
  @Get('account-org-units')
  async accountOrgUnits(@Req() request: AuthenticatedRequest) {
    return this.users.accountOrgUnits.read(
      request.session,
      request.correlationId,
    );
  }

  /** Each account action that the person holds for one user, with its refusal. */
  @Get(':userId/account-actions')
  async accountActions(
    @Req() request: AuthenticatedRequest,
    @Param('userId') userId: string,
  ) {
    return this.users.accounts.actions(
      request.session,
      userIdSchema.parse(userId),
      request.correlationId,
    );
  }

  @Get(':userId')
  async user(
    @Req() request: AuthenticatedRequest,
    @Param('userId') userId: string,
  ) {
    const id = userIdSchema.parse(userId);
    await this.current(request);
    return { user: await this.users.user(request.session, id) };
  }
}
