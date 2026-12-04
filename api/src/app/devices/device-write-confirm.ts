import { randomUUID } from 'node:crypto';
import {
  deviceUpdateJobReceiptSchema,
  type DeviceUpdateJobReceipt,
} from '@campus/application-contracts';
import {
  JobPlanner,
  type JobImportPlan,
  type PlannerQueryClient,
  type PlannerStagedArtifact,
} from '../jobs/job-planner';
import { deviceWriteFunctionError } from './device-updates';

/**
 * The planner confirmation of the fan-out addendum section 3. One transaction runs the first
 * confirmation checks, the planner, and the second confirmation checks. Card B9 calls it from the
 * device update and device action confirmations and from the import execution.
 */

export interface WriteConfirmDatabase {
  connection: PlannerQueryClient;
  transaction<T>(run: (client: PlannerQueryClient) => Promise<T>): Promise<T>;
}

/** The files of a plan that a rolled-back transaction leaves behind. */
export interface WriteConfirmStorage {
  discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<unknown>;
}

/** One confirmation request. The actor and the customer name the session of the route. */
export interface WriteConfirmRequest {
  actorId: string;
  permissionVersion: number;
  customerId: string;
  previewId: string;
  manifestDigest: string;
  /** The trimmed typed phrase of the action, or null for an action without a phrase. */
  typedPhrase: string | null;
}

/** The answer of one confirmation. The receipt is the same object that the old path answers. */
export interface WriteConfirmation {
  receipt: DeviceUpdateJobReceipt;
  existing: boolean;
}

/** One preview of one import confirmation, in the order of the confirmation calls. */
export interface ImportConfirmPreview {
  previewId: string;
  manifestDigest: string;
  /** The trimmed typed phrase of the action, or null for an action without a phrase. */
  typedPhrase: string | null;
}

/**
 * The confirmation request of the one import job (IMP-2 addendum section 3). Every preview of the
 * plan confirms the one job, so the caller names its whole preview list once.
 */
export interface ImportConfirmRequest {
  actorId: string;
  permissionVersion: number;
  customerId: string;
  previews: ImportConfirmPreview[];
}

/** The answer of one import confirmation: the one job that the planner wrote. */
export interface ImportConfirmation {
  plan: JobImportPlan;
}

export interface ConfirmWithinOptions {
  /** The files staged before this call, for `discardStaged` after a rollback. */
  staged?: PlannerStagedArtifact[];
  /** Keep the preview targets for the caller's later import link (Execute). */
  keepPreviewTargets?: boolean;
}

const beginSql =
  'SELECT cc.begin_device_write_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::text) AS result';
const finishSql =
  'SELECT cc.finish_device_write_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid) AS result';

function receiptOf(value: unknown): DeviceUpdateJobReceipt {
  return deviceUpdateJobReceiptSchema.parse(value);
}

export class DeviceWriteConfirm {
  private readonly database: WriteConfirmDatabase;
  private readonly planner: JobPlanner;
  private readonly storage: WriteConfirmStorage;

  constructor(
    database: WriteConfirmDatabase,
    planner: JobPlanner,
    storage: WriteConfirmStorage,
  ) {
    this.database = database;
    this.planner = planner;
    this.storage = storage;
  }

  /**
   * The confirmation of section 3 in one transaction: `cc.begin_device_write_confirm`, the
   * planner, and `cc.finish_device_write_confirm`. A refusal maps through
   * `deviceWriteFunctionError`. A throw rolls the transaction back, and each staged file goes to
   * `discardStaged`, as the import path does.
   */
  async confirm(request: WriteConfirmRequest): Promise<WriteConfirmation> {
    const staged: PlannerStagedArtifact[] = [];
    try {
      return await this.database.transaction((client) =>
        this.confirmWithin(client, request, { staged }),
      );
    } catch (error) {
      for (const descriptor of staged)
        await this.storage.discardStaged(descriptor).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The steps of `confirm` on the caller's transaction client. Execute calls this inside its plan
   * transaction and keeps the preview targets until its link has run.
   */
  async confirmWithin(
    client: PlannerQueryClient,
    request: WriteConfirmRequest,
    options: ConfirmWithinOptions = {},
  ): Promise<WriteConfirmation> {
    const begun = await this.call(client, beginSql, [
      request.actorId,
      request.permissionVersion,
      request.customerId,
      request.previewId,
      request.manifestDigest,
      request.typedPhrase,
    ]);
    const beginOutcome = String(begun['outcome']);
    if (beginOutcome === 'existing')
      return { receipt: receiptOf(begun['receipt']), existing: true };
    if (beginOutcome !== 'ready') deviceWriteFunctionError(begun);
    const plan = await this.planner.plan(
      client,
      {
        customerId: request.customerId,
        previewId: request.previewId,
        confirmerId: request.actorId,
        permissionVersion: request.permissionVersion,
        // A new correlation ID for each confirmation, as the old path passes one.
        correlationId: randomUUID(),
      },
      {
        staged: options.staged,
        keepPreviewTargets: options.keepPreviewTargets === true,
      },
    );
    const finished = await this.call(client, finishSql, [
      request.actorId,
      request.permissionVersion,
      request.customerId,
      request.previewId,
      plan.jobId,
    ]);
    const finishOutcome = String(finished['outcome']);
    if (finishOutcome === 'created')
      return { receipt: receiptOf(finished['receipt']), existing: false };
    // A refusal after the planner rolls back every row and file of this transaction.
    return deviceWriteFunctionError(finished);
  }

  /**
   * The one confirmation of an Execute (IMP-2 addendum section 3): `cc.begin_device_write_confirm`
   * for every preview in the order of the request, one `planImport` call, and
   * `cc.finish_device_write_confirm` for every preview with the one job. Every begin answer must be
   * `ready` and every finish answer must be `created`. The preview targets stay for the caller's
   * import link, which runs before the caller's one drop. A throw rolls the transaction back, and
   * each staged file goes to `discardStaged`, as the separate confirmation does.
   */
  async confirmImportWithin(
    client: PlannerQueryClient,
    request: ImportConfirmRequest,
    options: ConfirmWithinOptions = {},
  ): Promise<ImportConfirmation> {
    if (request.previews.length < 1 || request.previews.length > 7)
      throw new Error('The import confirmation names one to seven previews.');
    // Step 1: every preview passes its own begin check, in the order of the request. Each preview
    // keeps its own action, so each keeps its own permission and phrase check.
    for (const preview of request.previews) {
      const begun = await this.call(client, beginSql, [
        request.actorId,
        request.permissionVersion,
        request.customerId,
        preview.previewId,
        preview.manifestDigest,
        preview.typedPhrase,
      ]);
      const outcome = String(begun['outcome']);
      if (outcome === 'ready') continue;
      // An import preview is fresh in its Execute transaction, so a job here is a programming
      // fault. A refusal maps through the confirmation vocabulary.
      if (outcome === 'existing')
        throw new Error('The import confirmation found a confirmed preview.');
      deviceWriteFunctionError(begun);
    }
    // Step 2: one planner call reads every preview target and writes the one job.
    const plan = await this.planner.planImport(
      client,
      {
        customerId: request.customerId,
        previewIds: request.previews.map((preview) => preview.previewId),
        confirmerId: request.actorId,
        permissionVersion: request.permissionVersion,
        // A new correlation ID for the one job, as the separate confirmation passes one.
        correlationId: randomUUID(),
      },
      { staged: options.staged },
    );
    // Step 3: every preview holds the one job, and each finish check answers `created`.
    for (const preview of request.previews) {
      const finished = await this.call(client, finishSql, [
        request.actorId,
        request.permissionVersion,
        request.customerId,
        preview.previewId,
        plan.jobId,
      ]);
      if (String(finished['outcome']) !== 'created')
        deviceWriteFunctionError(finished);
    }
    return { plan };
  }

  private async call(
    client: PlannerQueryClient,
    text: string,
    values: unknown[],
  ): Promise<Record<string, unknown>> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The confirmation function returned no result.');
    return row['result'] as Record<string, unknown>;
  }
}
