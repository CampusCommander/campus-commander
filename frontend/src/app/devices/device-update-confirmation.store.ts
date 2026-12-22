import { Injectable, inject } from '@angular/core';
import {
  deviceUpdateFieldSchema,
  deviceUpdateModeSchema,
  jobScheduleBodySchema,
  type DeviceUpdateEdit,
  type DeviceUpdateJobReceipt,
  type DeviceUpdatePreview,
  type DeviceUpdateSelectionChange,
} from '@campus/application-contracts';
import { z } from 'zod';
import { AuthStore } from '../auth.store';
import {
  DeviceUpdateFlow,
  confirmationMayExist,
  type FlowProblemKind,
  type FlowRead,
} from './device-update-flow';

/** The storage prefix of one person's uncertain confirmations in this tab. */
export const CONFIRMATION_PREFIX = 'cc.device-update-confirmation.';

/**
 * The confirmation that a page submitted, kept until its acceptance is known. `entries`
 * carries the submitted grid rows, so a replay that recovers the receipt can settle them
 * (mockup state 09). `duplicates` keeps the duplicate Asset tag evidence, so a recovered
 * receipt still names the other serial number (B3).
 */
const submittedConfirmationSchema = z.strictObject({
  previewId: z.uuid(),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /**
   * The sheet source that sent the confirmation. Settlement returns to that source's draft,
   * so a recovered grid receipt never clears the single-device draft (B2).
   */
  source: z.enum(['selection', 'grid', 'device']).optional(),
  /** The person who confirmed. A late answer settles only under this principal (B5). */
  submittedBy: z.uuid().optional(),
  schedule: jobScheduleBodySchema.optional(),
  entries: z
    .array(
      z.strictObject({
        deviceId: z.string().min(1).max(128),
        field: deviceUpdateFieldSchema,
        mode: deviceUpdateModeSchema,
        value: z.string().max(4096).optional(),
        baselineValue: z.string().max(4096).nullable(),
      }),
    )
    .max(2500)
    .optional(),
  duplicates: z
    .array(
      z.strictObject({
        serialNumber: z.string().max(256),
        duplicateSerialNumber: z.string().max(256).nullable(),
        approvedValue: z.string().max(4096),
      }),
    )
    // A warning never discards the identity that prevents a second job. The bound follows
    // the 500-device, five-field draft bound (B3).
    .max(2500)
    .optional(),
});
export type SubmittedConfirmation = z.infer<typeof submittedConfirmationSchema>;

/**
 * The answer to a replay of a retained confirmation. `none` means the person holds
 * no record. `expired` means a 410 proved that no job exists. `unresolved` means the
 * answer arrives before the API's existing-receipt lookup, so it cannot prove that
 * the first request created no job.
 */
export type ConfirmationReplay =
  | { kind: 'none' }
  | {
      kind: 'receipt';
      receipt: DeviceUpdateJobReceipt;
      /** The record whose replay answered, so a grid save can settle its rows. */
      submitted?: SubmittedConfirmation;
    }
  | { kind: 'expired' }
  | {
      kind: 'unresolved';
      submitted: SubmittedConfirmation;
      answer: FlowProblemKind;
      expiresAt: string | null;
    }
  | {
      kind: 'problem';
      answer: FlowProblemKind;
      expiresAt: string | null;
    }
  | { kind: 'uncertain'; submitted: SubmittedConfirmation };

/** The answer to a request that creates a preview after the replay. */
export type PreviewPreparation =
  | {
      kind: 'preview';
      preview: DeviceUpdatePreview;
    }
  | {
      kind: 'receipt';
      receipt: DeviceUpdateJobReceipt;
      submitted?: SubmittedConfirmation;
    }
  | {
      kind: 'unresolved';
      submitted: SubmittedConfirmation;
      answer: FlowProblemKind;
      expiresAt: string | null;
    }
  | {
      kind: 'problem';
      answer: FlowProblemKind;
      expiresAt: string | null;
      /** The destination of a `400 destination-outside-scope` answer. */
      orgUnitPath?: string | null;
    }
  | { kind: 'uncertain'; submitted: SubmittedConfirmation };

/**
 * The uncertain confirmation of design 2.4. A confirmation whose answer was lost
 * keeps its submitted preview and digest in this tab, so a replay sends the
 * identical request and recovers the receipt of a job that the first request
 * created. Every path that shows an expired preview or creates a preview resolves
 * these records first (UI-07, UI-08).
 */
@Injectable({ providedIn: 'root' })
export class DeviceUpdateConfirmationStore {
  private readonly auth = inject(AuthStore);
  private readonly flow = inject(DeviceUpdateFlow);

  /** Keep the submitted confirmation until an answer settles its acceptance. */
  retain(submitted: SubmittedConfirmation): void {
    const key = this.key(submitted.previewId);
    if (!key) return;
    // Never store one person's confirmation under another person's prefix, and never
    // replace a record that another person bound (B5).
    const principal = this.auth.session()?.identity.id;
    if (
      submitted.submittedBy !== undefined &&
      principal !== undefined &&
      submitted.submittedBy !== principal
    )
      return;
    try {
      sessionStorage.setItem(key, JSON.stringify(submitted));
    } catch {
      // The page still holds the submission in memory.
    }
  }

  release(previewId: string): void {
    const key = this.key(previewId);
    if (!key) return;
    try {
      sessionStorage.removeItem(key);
    } catch {
      // A blocked storage area holds nothing to remove.
    }
  }

  retained(previewId: string): SubmittedConfirmation | null {
    const key = this.key(previewId);
    return key ? this.read(key) : null;
  }

  /** Every uncertain confirmation of this person in this tab. */
  pending(): SubmittedConfirmation[] {
    const prefix = this.prefix();
    if (!prefix) return [];
    const keys: string[] = [];
    try {
      for (let index = 0; index < sessionStorage.length; index++) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(prefix)) keys.push(key);
      }
    } catch {
      // A blocked storage area holds no record.
      return [];
    }
    return keys
      .map((key) => this.read(key))
      .filter((record): record is SubmittedConfirmation => record !== null);
  }

  /**
   * Replay every uncertain confirmation of this person. A 410 proves that no job
   * exists, so its record clears and the caller proceeds. Any other answer ends the
   * replay: a receipt, an unresolved answer that may hide a job, the named problem,
   * or the uncertain state.
   */
  async resolvePending(): Promise<ConfirmationReplay> {
    let last: ConfirmationReplay = { kind: 'none' };
    for (const submitted of this.pending()) {
      const answer = await this.replay(submitted);
      if (answer.kind !== 'expired') return answer;
      last = answer;
    }
    return last;
  }

  /**
   * Create a preview from the draft, but only after every uncertain confirmation
   * has an answer. A retained record may hold the receipt of a job that already
   * exists, so a replacement preview must wait for the replay.
   */
  async preparePreview(
    changes?: readonly DeviceUpdateSelectionChange[],
  ): Promise<PreviewPreparation> {
    const replay = await this.resolvePending();
    if (replay.kind === 'receipt') return replay;
    if (replay.kind === 'problem') return replay;
    if (replay.kind === 'unresolved') return replay;
    if (replay.kind === 'uncertain') return replay;
    const prepared = await this.flow.prepareFromDraft(changes);
    return this.preparation(prepared);
  }

  /**
   * Create an edit-list preview for the grid draft, but only after every uncertain
   * confirmation has an answer. The edit route reads the devices from Google first, so its
   * 413 and 503 answers keep the draft.
   */
  async prepareEdits(
    edits: readonly DeviceUpdateEdit[],
  ): Promise<PreviewPreparation> {
    const replay = await this.resolvePending();
    if (replay.kind === 'receipt') return replay;
    if (replay.kind === 'problem') return replay;
    if (replay.kind === 'unresolved') return replay;
    if (replay.kind === 'uncertain') return replay;
    const prepared = await this.flow.prepareFromEdits(edits);
    return this.preparation(prepared);
  }

  private preparation(
    prepared: FlowRead<DeviceUpdatePreview>,
  ): PreviewPreparation {
    return prepared.ok
      ? { kind: 'preview', preview: prepared.value }
      : {
          kind: 'problem',
          answer: prepared.answer,
          expiresAt: prepared.expiresAt,
          ...(prepared.orgUnitPath
            ? { orgUnitPath: prepared.orgUnitPath }
            : {}),
        };
  }

  private async replay(
    submitted: SubmittedConfirmation,
  ): Promise<ConfirmationReplay> {
    const result =
      submitted.schedule === undefined
        ? await this.flow.confirm(submitted.previewId, submitted.manifestDigest)
        : await this.flow.confirm(
            submitted.previewId,
            submitted.manifestDigest,
            submitted.schedule,
          );
    if (result.ok) {
      this.release(submitted.previewId);
      return { kind: 'receipt', receipt: result.value, submitted };
    }
    if (result.answer === 'preview-expired') {
      this.release(submitted.previewId);
      return { kind: 'expired' };
    }
    if (result.answer === 'confirm-uncertain') {
      return { kind: 'uncertain', submitted };
    }
    // Some named answers arrive before the API checks for an existing receipt. They
    // cannot prove that the first request created no job, so the identity stays.
    if (confirmationMayExist(result.answer)) {
      return {
        kind: 'unresolved',
        submitted,
        answer: result.answer,
        expiresAt: result.expiresAt,
      };
    }
    // A definitive named answer settles the record. The design names every 4xx it
    // returns after the receipt lookup, so its Scope item 5 message tells the operator
    // what happened.
    this.release(submitted.previewId);
    return {
      kind: 'problem',
      answer: result.answer,
      expiresAt: result.expiresAt,
    };
  }

  /** One record for each person and preview. */
  private key(previewId: string): string | null {
    const prefix = this.prefix();
    return prefix ? `${prefix}${previewId}` : null;
  }

  private prefix(): string | null {
    const principal = this.auth.session()?.identity.id;
    return principal ? `${CONFIRMATION_PREFIX}${principal}.` : null;
  }

  /** A malformed record cannot drive a replay, so it clears. */
  private read(key: string): SubmittedConfirmation | null {
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const parsed = submittedConfirmationSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      sessionStorage.removeItem(key);
      return null;
    } catch {
      return null;
    }
  }
}
