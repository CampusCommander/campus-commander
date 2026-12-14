import { randomUUID } from 'node:crypto';
import { PayloadTooLargeException } from '@nestjs/common';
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
import {
  JobStart,
  type JobCreation,
  type JobStartInput,
} from '../jobs/job-start';
import { defineJobWorkflows } from '../jobs/job-workflows';
import { deviceWriteFunctionError } from './device-updates';

/**
 * The one confirmation entry point of a device write. One transaction runs the first confirmation
 * checks, the confirmation, and the second confirmation checks. Card B9 calls it from the device
 * update and device action confirmations and from the import execution.
 *
 * Slice 6a adds the confirm switch: an update or status action creates a new-model job and starts
 * the generic execution workflow (scope item 9). Every other action keeps the planner path, so a
 * command confirm and an import Execute stay on the dispatcher until card 6b and slice 9.
 */

/**
 * The workflow of each new-model device type (design 6.4, slice 6a scope item 9). The registry is
 * the extension point of one family module (eng-lead ruling 2026-12-12 04:40).
 */
defineJobWorkflows([
  ['deviceUpdate', 'job_execution'],
  ['deviceStatus', 'job_execution'],
  // Card 6b: a command type ends in the poll loop, so it runs the poll flow.
  ['deviceCommand', 'job_execution_poll'],
]);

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
  /**
   * The launch of a new-model job that this call created. It runs after the commit of the
   * confirmation transaction, because the jobConfig file and the Kestra start follow it.
   */
  onCreated?: (launch: () => Promise<void>) => void;
}

const beginSql =
  'SELECT cc.begin_device_write_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::text) AS result';
const finishSql =
  'SELECT cc.finish_device_write_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid) AS result';
const linkSql = 'SELECT cc.link_device_write_job($1::uuid,$2::uuid) AS result';

/**
 * The created time that the capacity check passes. `cc.create_job` answers the 24-character ISO
 * form, so a sample of the same width counts the same bytes.
 */
const capacityCreatedOn = '1970-01-01T00:00:00.000Z';

/** The contract order of the five writable fields (addendum section 2.5). */
const fieldOrder = [
  'annotatedLocation',
  'annotatedAssetId',
  'annotatedUser',
  'notes',
  'orgUnitPath',
];

/** The action that runs the update family. Every other field action is not a device write. */
const updateActions: ReadonlySet<string> = new Set(['annotated-location']);

/** The three actions that run the status family (slice 6a ruling 2). */
const statusActions: ReadonlySet<string> = new Set([
  'disable',
  'reenable',
  'deprovision',
]);

/** The three actions that run the command family (card 6b scope item 2). */
const commandActions: ReadonlySet<string> = new Set([
  'reboot',
  'wipe-users',
  'powerwash',
]);

/** One eligible target of the stored preview. */
interface TargetRow {
  ordinal: number;
  deviceId: string;
  orgUnitPath: string | null;
  observedValue: string | null;
}

/** One eligible field row of the stored preview. */
interface FieldRow {
  ordinal: number;
  field: string;
  baselineValue: string | null;
  requestedValue: string | null;
}

/** The stored preview that the confirm switch reads, as the planner reads it. */
interface PreviewPlan {
  action: string;
  actionVersion: number;
  deprovisionReason: string | null;
}

function receiptOf(value: unknown): DeviceUpdateJobReceipt {
  return deviceUpdateJobReceiptSchema.parse(value);
}

export class DeviceWriteConfirm {
  private readonly database: WriteConfirmDatabase;
  private readonly planner: JobPlanner;
  private readonly storage: WriteConfirmStorage;
  private readonly jobStart: JobStart;

  constructor(
    database: WriteConfirmDatabase,
    planner: JobPlanner,
    storage: WriteConfirmStorage,
    jobStart: JobStart,
  ) {
    this.database = database;
    this.planner = planner;
    this.storage = storage;
    this.jobStart = jobStart;
  }

  /**
   * The confirmation of section 3 in one transaction: `cc.begin_device_write_confirm`, the
   * confirmation, and `cc.finish_device_write_confirm`. A refusal maps through
   * `deviceWriteFunctionError`. A throw rolls the transaction back, and each staged file goes to
   * `discardStaged`, as the import path does.
   *
   * A new-model job writes its jobConfig and starts its workflow after the commit, because the
   * row must hold no execution when either call fails (slice 5 ruling 7).
   */
  async confirm(request: WriteConfirmRequest): Promise<WriteConfirmation> {
    const staged: PlannerStagedArtifact[] = [];
    const pending: { launch?: () => Promise<void> } = {};
    let confirmation: WriteConfirmation;
    try {
      confirmation = await this.database.transaction((client) =>
        this.confirmWithin(client, request, {
          staged,
          onCreated: (launch) => {
            pending.launch = launch;
          },
        }),
      );
    } catch (error) {
      for (const descriptor of staged)
        await this.storage.discardStaged(descriptor).catch(() => undefined);
      throw error;
    }
    // A failed file write or Kestra start answers as `JobStart` answers it: 503, and the row keeps
    // no execution (slice 5 ruling 7).
    if (pending.launch) await pending.launch();
    return confirmation;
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
    const preview = await this.preview(client, request);
    // Slice 6a scope item 9 and card 6b scope item 6: an update, status, or command action runs
    // the new path. Every other action keeps the planner path (guard G14).
    if (
      updateActions.has(preview.action) ||
      statusActions.has(preview.action) ||
      commandActions.has(preview.action)
    )
      return await this.confirmDeviceWithin(client, request, preview, options);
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

  /**
   * The confirm switch of slice 6a scope item 9. One transaction holds the begin check, the stored
   * preview reads, `cc.create_job`, `cc.link_device_write_job`, and `cc.finish_device_write_confirm`.
   * The jobConfig write and the Kestra start run after the commit through `onCreated`.
   *
   * The jobConfig holds only eligible targets, each with its before and requested values (guard
   * G13). The round size is frozen from `googleBatchLimit` at confirm time (guard G2).
   */
  private async confirmDeviceWithin(
    client: PlannerQueryClient,
    request: WriteConfirmRequest,
    preview: PreviewPlan,
    options: ConfirmWithinOptions,
  ): Promise<WriteConfirmation> {
    const settings = await this.call(
      client,
      'SELECT cc.job_settings($1) AS result',
      [request.customerId],
    );
    const roundSize = Number(settings['googleBatchLimit']);
    if (!Number.isInteger(roundSize) || roundSize < 1 || roundSize > 250)
      throw new Error('The job settings answer no Google batch limit.');
    const isUpdate = updateActions.has(preview.action);
    const changes = isUpdate
      ? await this.rows(
          client,
          `SELECT field,mode,value FROM cc.device_update_changes WHERE preview_id=$1
        ORDER BY array_position($2::text[],field)`,
          [request.previewId, fieldOrder],
        )
      : [];
    const targets = (
      await this.rows(
        client,
        `SELECT t.ordinal,t.device_id,t.org_unit_path,t.observed_value
          FROM cc.device_update_preview_targets t
          WHERE t.preview_id=$1 AND t.disposition='eligible' ORDER BY t.ordinal`,
        [request.previewId],
      )
    ).map(
      (row): TargetRow => ({
        ordinal: Number(row['ordinal']),
        deviceId: String(row['device_id']),
        orgUnitPath:
          row['org_unit_path'] === null ? null : String(row['org_unit_path']),
        observedValue:
          row['observed_value'] === null ? null : String(row['observed_value']),
      }),
    );
    const fields = !isUpdate
      ? []
      : (
          await this.rows(
            client,
            `SELECT f.ordinal,f.field,f.baseline_value,f.requested_value
          FROM cc.device_update_target_fields f
          JOIN cc.device_update_preview_targets t
            ON t.preview_id=f.preview_id AND t.ordinal=f.ordinal
          WHERE f.preview_id=$1 AND t.disposition='eligible' AND f.disposition='eligible'
          ORDER BY f.ordinal,array_position($2::text[],f.field)`,
            [request.previewId, fieldOrder],
          )
        ).map(
          (row): FieldRow => ({
            ordinal: Number(row['ordinal']),
            field: String(row['field']),
            baselineValue:
              row['baseline_value'] === null
                ? null
                : String(row['baseline_value']),
            requestedValue:
              row['requested_value'] === null
                ? null
                : String(row['requested_value']),
          }),
        );
    const items = jobItems(preview.action, targets, fields);
    if (items.length === 0)
      deviceWriteFunctionError({ outcome: 'nothing-to-update' });
    const type = updateActions.has(preview.action)
      ? 'deviceUpdate'
      : statusActions.has(preview.action)
        ? 'deviceStatus'
        : 'deviceCommand';
    const input: JobStartInput = {
      session: {
        identity: {
          id: request.actorId,
          permissionVersion: request.permissionVersion,
        },
      },
      customerId: request.customerId,
      type,
      options:
        type === 'deviceUpdate'
          ? {
              action: preview.action,
              actionVersion: preview.actionVersion,
              changes: changes.map((row) => ({
                field: row['field'],
                mode: row['mode'],
                value: row['value'],
              })),
              roundSize,
            }
          : type === 'deviceStatus'
            ? {
                action: preview.action,
                deprovisionReason: preview.deprovisionReason,
                roundSize,
              }
            : { action: preview.action, roundSize },
      data: { devices: items },
      targetCount: items.length,
      action: preview.action,
      targetOrgUnitPaths: [
        ...new Set(
          targets
            .map((target) => target.orgUnitPath)
            .filter((path): path is string => path !== null),
        ),
      ],
      correlationId: randomUUID(),
    };
    // Review round 1 R4: a deterministic capacity refusal runs before the job row and the preview
    // link commit, so a supported preview above the cap answers 413 and keeps no unusable link. An
    // actual write or start fault after the commit still answers 503 through `launch`.
    // Review rounds 3 R4c and 4 R4d: the aggregate results file is part of the same capacity
    // contract, measured from the admitted items and bounded by the one-string writer capacity, so
    // a start whose results bound is above the cap refuses here too.
    if (
      this.jobStart.jobConfigBytes(input, capacityCreatedOn) >
        this.jobStart.maximumJobConfigBytes ||
      this.jobStart.resultBytesUpperBound(input) >
        this.jobStart.maximumJobResultsBytes
    )
      throw new PayloadTooLargeException({ reason: 'selection-too-large' });
    const creation: JobCreation = await this.jobStart.create(client, input);
    await this.call(client, linkSql, [request.previewId, creation.jobId]);
    const finished = await this.call(client, finishSql, [
      request.actorId,
      request.permissionVersion,
      request.customerId,
      request.previewId,
      creation.jobId,
    ]);
    if (String(finished['outcome']) !== 'created')
      deviceWriteFunctionError(finished);
    // The launch runs after the commit: jobConfig first, then the Kestra start.
    options.onCreated?.(async () => {
      await this.jobStart.launch(creation, input);
    });
    return { receipt: receiptOf(finished['receipt']), existing: false };
  }

  /** Read the stored preview of the confirmation, as the planner reads it. */
  private async preview(
    client: PlannerQueryClient,
    request: WriteConfirmRequest,
  ): Promise<PreviewPlan> {
    const rows = await this.rows(
      client,
      `SELECT action,action_version,deprovision_reason FROM cc.device_update_previews
        WHERE preview_id=$1 AND customer_id=$2`,
      [request.previewId, request.customerId],
    );
    const row = rows[0];
    if (!row) deviceWriteFunctionError({ outcome: 'not-found' });
    return {
      action: String(row['action']),
      actionVersion: Number(row['action_version']),
      deprovisionReason:
        row['deprovision_reason'] === null
          ? null
          : String(row['deprovision_reason']),
    };
  }

  private async rows(
    client: PlannerQueryClient,
    text: string,
    values: unknown[],
  ): Promise<Record<string, unknown>[]> {
    return (await client.query(text, values)).rows;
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

/**
 * One item per eligible target, each with its before and requested values (guard G13). An update
 * item holds one entry per eligible field. A status item holds the cached status of its target.
 */
function jobItems(
  action: string,
  targets: readonly TargetRow[],
  fields: readonly FieldRow[],
): Record<string, unknown>[] {
  // A command item carries the device ID only: the command has no payload (card 6b scope item 2).
  if (commandActions.has(action))
    return targets.map((target) => ({ [target.deviceId]: {} }));
  if (!updateActions.has(action))
    return targets.map((target) => ({
      [target.deviceId]: { status: { before: target.observedValue } },
    }));
  const byOrdinal = new Map<number, Record<string, unknown>>();
  for (const field of fields) {
    const entry = byOrdinal.get(field.ordinal) ?? {};
    entry[field.field] = {
      before: field.baselineValue,
      requested: field.requestedValue,
    };
    byOrdinal.set(field.ordinal, entry);
  }
  const items: Record<string, unknown>[] = [];
  for (const target of targets) {
    const entry = byOrdinal.get(target.ordinal);
    // A target without an eligible field writes nothing, so it is no item of the job.
    if (!entry || Object.keys(entry).length === 0) continue;
    items.push({ [target.deviceId]: entry });
  }
  return items;
}
