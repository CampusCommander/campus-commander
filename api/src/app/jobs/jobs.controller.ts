import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  entityTypeSchema,
  jobAccountRowViewSchema,
  jobActionSchema,
  jobAttributeRowViewSchema,
  jobDisplayIdSchema,
  jobEventSchema,
  jobEventsChannel,
  jobStatusSchema,
  userImportChangeRowsQuerySchema,
  type JobEvent,
} from '@campus/application-contracts';
import { AuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { requireReconcileActions } from '../devices/device-updates-actions';
import { JobRouteSwitch } from './job-route-switch';
import { JobsService } from './jobs.service';
import {
  attributeRowCursorSchema,
  decodeIndexCursor,
  operationCursorSchema,
} from './jobs';

/** A repeated query key or a comma-separated value. */
const many = <Schema extends z.ZodTypeAny>(schema: Schema, max = 100) =>
  z
    .preprocess(
      (value) =>
        value === undefined
          ? undefined
          : Array.isArray(value)
            ? value
            : String(value).split(','),
      z.array(schema).max(max),
    )
    .optional();

const listQuerySchema = z.strictObject({
  jobId: jobDisplayIdSchema.optional(),
  status: many(jobStatusSchema),
  action: many(jobActionSchema),
  entityType: many(entityTypeSchema),
  requestedBy: many(z.uuid()),
  createdFrom: z.iso.datetime({ offset: true }).optional(),
  createdTo: z.iso.datetime({ offset: true }).optional(),
  finishedFrom: z.iso.datetime({ offset: true }).optional(),
  finishedTo: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** One operation number names one stored operation. `all` belongs to the flow, never to this route. */
const operationNumberSchema = z.coerce.number().int().min(1).max(2_147_483_647);

const operationsQuerySchema = z.strictObject({
  attention: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  // The operation numbers of the changes on one results page. The dialog reads them in one call
  // (design section 8), so the route bounds the list at ten.
  number: many(operationNumberSchema, 10),
  // The route answers "<operation>:<fieldPosition>", so it accepts the cursor that it returned.
  cursor: operationCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const requestersQuerySchema = z.strictObject({
  query: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});

/** The executions page cursor is the last execution number of the previous page (Ruling 9). */
const executionsQuerySchema = z.strictObject({
  cursor: z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** The targets page cursor is the index of the next item in the job file (Ruling 10). */
const targetsQuerySchema = z.strictObject({
  cursor: z
    .string()
    .regex(/^\d{1,9}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/**
 * The value result rows of one value job (card J4). The route answers
 * `<ordinal>:<schemaName>.<fieldName>`, so the cursor schema accepts the cursor that it returned.
 */
const attributeRowsQuerySchema = z.strictObject({
  view: jobAttributeRowViewSchema.optional(),
  cursor: attributeRowCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/**
 * The result rows of one account job (S4 design section 2). `decodeIndexCursor` tests the cursor,
 * so each bad cursor answers `invalid-cursor`.
 */
const accountRowsQuerySchema = z.strictObject({
  view: jobAccountRowViewSchema.optional(),
  cursor: z.unknown().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/** The cancel request carries no revision, so its body is an empty strict object (design section 1). */
const cancelBodySchema = z.strictObject({});

/** The job channel and its schema. The Jobs stream sends `job-changed` only. */
export const jobListener = {
  channel: jobEventsChannel,
  parse: (message: string): JobEvent | null => {
    try {
      const parsed = jobEventSchema.safeParse(JSON.parse(message));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  },
};

@Controller('api/jobs')
@UseGuards(AuthGuard)
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly auth: AuthService,
    private readonly routes: JobRouteSwitch,
  ) {}

  @Get()
  async list(@Req() request: AuthenticatedRequest, @Query() query: unknown) {
    const input = listQuerySchema.parse(query);
    // The reads open for a Users reader (owner ruling 2026-12-13) and keep the job visibility rule, so
    // the caller lists its own jobs alone. The writes keep the Jobs gate of `customer`.
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.list(
      request.session,
      customerId,
      input,
      input.cursor,
      input.limit,
    );
  }

  @Get('activity')
  async activity(@Req() request: AuthenticatedRequest) {
    const customerId = await this.jobs.readCustomer(request.session);
    return this.routes.activity(request.session, customerId);
  }

  @Post('activity/seen')
  @HttpCode(200)
  async seen(@Req() request: AuthenticatedRequest) {
    await this.jobs.customer(request.session);
    return this.jobs.seen(request.session);
  }

  @Get('requesters')
  async requesters(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
  ) {
    const input = requestersQuerySchema.parse(query);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.requesters(
      request.session,
      customerId,
      input.query ?? '',
      input.limit,
    );
  }

  /** The executions of one visible job, newest first (slice 11c Ruling 9). */
  @Get(':displayId/executions')
  async executions(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = executionsQuerySchema.parse(query);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.executions(
      request.session,
      customerId,
      id,
      input.cursor,
      input.limit,
    );
  }

  /** The target devices of one visible job, in file order (slice 11c Ruling 10). */
  @Get(':displayId/targets')
  async targets(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = targetsQuerySchema.parse(query);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.targets(
      request.session,
      customerId,
      id,
      input.cursor,
      input.limit,
    );
  }

  @Get(':displayId')
  async detail(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    // The read validates the page parameters only after it identifies a category job, because
    // every other kind of job ignores them (card J4, item 6).
    return this.routes.detail(request.session, customerId, id, query);
  }

  @Get(':displayId/operations')
  async operations(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = operationsQuerySchema.parse(query);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.routes.operations(
      request.session,
      customerId,
      id,
      input.attention === true,
      input.cursor,
      input.limit,
      input.number,
    );
  }

  /** The value result rows of one value job (card J4, UM state 10). */
  @Get(':displayId/attribute-rows')
  async attributeRows(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = attributeRowsQuerySchema.parse(query);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.attributeRows(
      request.session,
      customerId,
      id,
      input.view ?? 'all',
      input.cursor,
      input.limit,
    );
  }

  /** The result rows of one account job (S4 design section 2, state 05 of the approved screens). */
  @Get(':displayId/account-rows')
  async accountRows(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = accountRowsQuerySchema.parse(query);
    const after = decodeIndexCursor(input.cursor);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.accountRows(
      request.session,
      customerId,
      id,
      input.view,
      after,
      input.limit,
    );
  }

  /** The change rows of one user import change job (S5-B6 scope item 1). */
  @Get(':displayId/user-import-rows')
  async userImportRows(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Query() query: unknown,
  ) {
    const input = userImportChangeRowsQuerySchema.parse(query);
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.readCustomer(request.session);
    return this.jobs.userImportRows(request.session, customerId, id, input);
  }

  /** Request the cancel of one job (design section 5). The SQL function decides every refusal. */
  @Post(':displayId/cancel')
  @HttpCode(200)
  async cancel(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Body() body: unknown,
  ) {
    cancelBodySchema.parse(body ?? {});
    const id = jobDisplayIdSchema.parse(displayId);
    const customerId = await this.jobs.cancelCustomer(request.session, id);
    return this.routes.cancel(
      request.session,
      customerId,
      id,
      request.correlationId,
    );
  }

  /** Start the read-back of one `unknown` operation (design section 2.6). */
  @Post(':displayId/operations/:operationNumber/reconcile')
  @HttpCode(202)
  async reconcile(
    @Req() request: AuthenticatedRequest,
    @Param('displayId') displayId: string,
    @Param('operationNumber') operationNumber: string,
  ) {
    const id = jobDisplayIdSchema.parse(displayId);
    const number = operationNumberSchema.parse(operationNumber);
    const customerId = await this.jobs.customer(request.session);
    return this.routes.reconcile(
      request.session,
      customerId,
      id,
      number,
      request.correlationId,
      (check) =>
        requireReconcileActions(
          this.auth,
          request.session,
          customerId,
          request.correlationId,
          check,
          () => this.jobs.requested(request.session, customerId, id),
        ),
    );
  }
}
