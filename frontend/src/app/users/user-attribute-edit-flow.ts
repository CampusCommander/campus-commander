import { DestroyRef, Injectable, inject } from '@angular/core';
import {
  GOOGLE_HEALTH_RECOVERY,
  googleFailureSchema,
  jobDetailSchema,
  userAttributeJobReceiptSchema,
  userAttributePreviewSchema,
  userAttributeTargetsPageSchema,
  type JobDetail,
  type UserAttributeEdit,
  type UserAttributeJobReceipt,
  type UserAttributePreview,
  type UserAttributeTarget,
  type UserAttributeTargetsPage,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  ATTRIBUTE_CATEGORY_CHANGED_TEXT,
  ATTRIBUTE_CONNECTION_TEXT,
  ATTRIBUTE_FAILED_TEXT,
  ATTRIBUTE_FORBIDDEN_TEXT,
  ATTRIBUTE_GRID_JOB_UNREADABLE_TEXT,
  ATTRIBUTE_GRID_NO_CHANGE_TEXT,
  ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT,
  ATTRIBUTE_GRID_READ_FAILED_TEXT,
  ATTRIBUTE_NO_CHANGE_TEXT,
  ATTRIBUTE_OFFLINE_TEXT,
  ATTRIBUTE_PERMISSION_CHANGED_TEXT,
  ATTRIBUTE_PREVIEW_CHANGED_TEXT,
  ATTRIBUTE_PREVIEW_CONFLICT_TEXT,
  ATTRIBUTE_PREVIEW_EXPIRED_TEXT,
  ATTRIBUTE_PREVIEW_UNAVAILABLE_TEXT,
  ATTRIBUTE_READ_FAILED_TEXT,
  ATTRIBUTE_REFUSED_TEXT,
  ATTRIBUTE_SCOPE_CHANGED_TEXT,
  ATTRIBUTE_SIZE_LIMIT_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';

/**
 * The surface that reads an answer. The details card keeps its sentences, and the grid
 * save and Set attributes name Google and the users (owner sign-off of S3, item 8).
 */
export type AttributeTextSurface = 'card' | 'grid';

/** The reason that tells a dead preview apart from a kept confirmation (S2-F2). */
export type AttributeFlowReason = 'scope-changed';

/** One flow answer: the value, or the sentence that the form shows. */
export type AttributeFlowAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; reason?: AttributeFlowReason };

/**
 * The answer of one confirmation. A refusal is a definite answer from Campus Commander.
 * An uncertain answer may have created the job, so the card keeps the preview identity
 * and replays the same confirmation (R1-D).
 */
export type AttributeConfirmAnswer =
  | { ok: true; value: UserAttributeJobReceipt }
  | {
      ok: false;
      message: string;
      uncertain: boolean;
      reason?: AttributeFlowReason;
    };

/** The five job statuses that need no more reads (job contracts, section 1.2). */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

/** The saved line that one job status answers (composition 13, B section 7.3). */
export type AttributeSaveOutcome =
  | 'saved'
  | 'partial'
  | 'failed'
  | 'unknown'
  | 'unsettled';

/** Whether one job status needs no more reads. */
export function isTerminalJobStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * The reads that follow one user write job, one each second: 10 minutes. The job reads each
 * change back from Google, which takes 40 to 90 seconds more (S4-W4, S4-W5).
 */
export const USER_JOB_FOLLOW_READS = 600;

/** The outcome of one terminal job status. */
export function attributeJobOutcome(status: string): AttributeSaveOutcome {
  if (status === 'completed') return 'saved';
  if (status === 'completed-with-errors') return 'partial';
  if (status === 'needs-review') return 'unknown';
  return 'failed';
}

/** The Google failure sentence of a 503 `user-read-failed` answer, or null. */
function readFailureText(raw: unknown): string | null {
  const failure = googleFailureSchema.safeParse(raw);
  if (!failure.success) return null;
  const entry = GOOGLE_HEALTH_RECOVERY[failure.data];
  return entry ? `${entry.label}. ${entry.recovery}` : null;
}

/** The sentence of one refused answer. The API message wins when it holds one. */
export function attributeAnswerMessage(
  status: number,
  body: unknown,
  surface: AttributeTextSurface = 'card',
): string {
  const answer =
    body !== null && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : {};
  const reason =
    typeof answer['reason'] === 'string'
      ? answer['reason']
      : typeof answer['code'] === 'string'
        ? answer['code']
        : '';
  const message =
    typeof answer['message'] === 'string' && answer['message'].trim().length
      ? answer['message']
      : null;
  // The card names these exact words for a body above the 64 MiB cap.
  if (status === 413) return ATTRIBUTE_SIZE_LIMIT_TEXT;
  if (status === 409) {
    if (reason === 'category-changed') return ATTRIBUTE_CATEGORY_CHANGED_TEXT;
    if (reason === 'preview-conflict') return ATTRIBUTE_PREVIEW_CONFLICT_TEXT;
    if (reason === 'preview-expired') return ATTRIBUTE_PREVIEW_EXPIRED_TEXT;
    if (reason === 'preview-changed') return ATTRIBUTE_PREVIEW_CHANGED_TEXT;
    if (reason === 'scope-changed') return ATTRIBUTE_SCOPE_CHANGED_TEXT;
    if (reason === 'connection-required' || reason === 'connection-changed')
      return ATTRIBUTE_CONNECTION_TEXT;
    if (reason === 'permission-changed')
      return ATTRIBUTE_PERMISSION_CHANGED_TEXT;
  }
  if (status === 422) {
    if (reason === 'nothing-to-update')
      return surface === 'grid'
        ? ATTRIBUTE_GRID_NO_CHANGE_TEXT
        : ATTRIBUTE_NO_CHANGE_TEXT;
    return message ?? ATTRIBUTE_REFUSED_TEXT;
  }
  // The preview route names an expired preview with 410 Gone (B section 13).
  if (status === 410) return ATTRIBUTE_PREVIEW_EXPIRED_TEXT;
  if (status === 409 && reason === 'preview-changed')
    return ATTRIBUTE_PREVIEW_CHANGED_TEXT;
  if (status === 503 && reason === 'user-read-failed')
    return (
      readFailureText(answer['failure']) ??
      (surface === 'grid'
        ? ATTRIBUTE_GRID_READ_FAILED_TEXT
        : ATTRIBUTE_READ_FAILED_TEXT)
    );
  if (status === 403) return ATTRIBUTE_FORBIDDEN_TEXT;
  if (status === 401) return ATTRIBUTE_PERMISSION_CHANGED_TEXT;
  if (status === 404)
    return surface === 'grid'
      ? ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT
      : ATTRIBUTE_PREVIEW_UNAVAILABLE_TEXT;
  return message ?? ATTRIBUTE_REFUSED_TEXT;
}

/** The reason of one refused answer that a caller acts on (S2-F2). */
export function attributeAnswerReason(
  status: number,
  body: unknown,
): AttributeFlowReason | undefined {
  const answer =
    body !== null && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : {};
  const reason =
    typeof answer['reason'] === 'string'
      ? answer['reason']
      : typeof answer['code'] === 'string'
        ? answer['code']
        : '';
  return status === 409 && reason === 'scope-changed'
    ? 'scope-changed'
    : undefined;
}

/** The invalid preview sentence of one surface. */
function previewUnavailableText(surface: AttributeTextSurface): string {
  return surface === 'grid'
    ? ATTRIBUTE_GRID_PREVIEW_UNAVAILABLE_TEXT
    : ATTRIBUTE_PREVIEW_UNAVAILABLE_TEXT;
}

/**
 * The preview, confirm, and job reads of the details card form (B section 10, design K25).
 * The browser sends the edits of the open save and reads one preview. It never loads
 * another user. The grid save and Set attributes read through the grid surface.
 */
@Injectable({ providedIn: 'root' })
export class UserAttributeEditFlow {
  private readonly auth = inject(AuthStore);
  /** The root injector's lifetime: its destroy ends the poll sleep. */
  private readonly destroyRef = inject(DestroyRef);
  /** The root injector was destroyed, so a late continuation reads no job. */
  private destroyed = false;
  /** The pending poll sleeps, so teardown ends each wait. */
  private readonly sleeps = new Set<() => void>();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      for (const end of [...this.sleeps]) end();
      this.sleeps.clear();
    });
  }

  /** `POST /api/users/attribute-previews` with one edit list. */
  async prepare(
    edits: readonly UserAttributeEdit[],
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeFlowAnswer<UserAttributePreview>> {
    return this.send(
      '/api/users/attribute-previews',
      { edits: [...edits] },
      (body) => userAttributePreviewSchema.safeParse(body),
      surface,
    );
  }

  /** One page of the preview rows, in the shape of the route. */
  async readTargetsPage(
    previewId: string,
    cursor: string | null,
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeFlowAnswer<UserAttributeTargetsPage>> {
    const query = new URLSearchParams({ limit: '1000' });
    if (cursor) query.set('cursor', cursor);
    try {
      const response = await this.auth.request(
        `/api/users/attribute-previews/${encodeURIComponent(previewId)}/targets?${query}`,
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        return {
          ok: false,
          message: attributeAnswerMessage(response.status, body, surface),
          reason: attributeAnswerReason(response.status, body),
        };
      const page = userAttributeTargetsPageSchema.safeParse(body);
      return page.success
        ? { ok: true, value: page.data }
        : { ok: false, message: previewUnavailableText(surface) };
    } catch {
      return { ok: false, message: ATTRIBUTE_OFFLINE_TEXT };
    }
  }

  /** Every frozen row of one preview through the route cursor. */
  async readTargets(
    previewId: string,
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeFlowAnswer<UserAttributeTarget[]>> {
    const targets: UserAttributeTarget[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const answer = await this.readTargetsPage(previewId, cursor, surface);
      if (!answer.ok) return answer;
      targets.push(...answer.value.targets);
      cursor = answer.value.nextCursor;
      if (!cursor) return { ok: true, value: targets };
    }
    return { ok: true, value: targets };
  }

  /** `POST .../{previewId}/confirm` with the digest and the acknowledgment. */
  async confirm(
    previewId: string,
    manifestDigest: string,
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeConfirmAnswer> {
    try {
      const response = await this.auth.request(
        `/api/users/attribute-previews/${encodeURIComponent(previewId)}/confirm`,
        { manifestDigest, acknowledged: true },
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        return {
          ok: false,
          message: attributeAnswerMessage(response.status, body, surface),
          reason: attributeAnswerReason(response.status, body),
          // A server failure may have committed the job. Only a client refusal is final.
          uncertain: response.status >= 500,
        };
      const parsed = userAttributeJobReceiptSchema.safeParse(body);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : {
            ok: false,
            message: previewUnavailableText(surface),
            uncertain: true,
          };
    } catch {
      return { ok: false, message: ATTRIBUTE_OFFLINE_TEXT, uncertain: true };
    }
  }

  /** `GET /api/jobs/{displayId}` for the value job of one receipt. */
  async readJob(
    displayId: string,
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeFlowAnswer<JobDetail>> {
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(displayId)}`,
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        return {
          ok: false,
          message: attributeAnswerMessage(response.status, body, surface),
          reason: attributeAnswerReason(response.status, body),
        };
      const job = jobDetailSchema.safeParse(body);
      return job.success
        ? { ok: true, value: job.data }
        : {
            ok: false,
            message:
              surface === 'grid'
                ? ATTRIBUTE_GRID_JOB_UNREADABLE_TEXT
                : ATTRIBUTE_FAILED_TEXT,
          };
    } catch {
      return { ok: false, message: ATTRIBUTE_OFFLINE_TEXT };
    }
  }

  /**
   * Poll the job of one receipt until it settles. A failed read is transient, so the card
   * keeps observing the accepted receipt instead of closing on the first miss (R1-E). A
   * terminal answer on the final allowed read settles the job too.
   */
  async waitForJob(
    displayId: string,
    attempts = USER_JOB_FOLLOW_READS,
    delayMs = 1000,
    isCancelled?: () => boolean,
    surface: AttributeTextSurface = 'card',
  ): Promise<AttributeFlowAnswer<JobDetail>> {
    if (this.destroyed) return { ok: false, message: ATTRIBUTE_UNSETTLED_TEXT };
    let answer = await this.readJob(displayId, surface);
    for (let attempt = 1; attempt < attempts; attempt++) {
      if (answer.ok && isTerminalJobStatus(answer.value.status)) return answer;
      if (isCancelled?.() || this.destroyed)
        return { ok: false, message: ATTRIBUTE_UNSETTLED_TEXT };
      await this.sleep(delayMs);
      if (isCancelled?.() || this.destroyed)
        return { ok: false, message: ATTRIBUTE_UNSETTLED_TEXT };
      answer = await this.readJob(displayId, surface);
    }
    // A terminal final answer settles; an open or unreadable one leaves the receipt in place.
    if (answer.ok && isTerminalJobStatus(answer.value.status)) return answer;
    return answer.ok
      ? { ok: false, message: ATTRIBUTE_UNSETTLED_TEXT }
      : answer;
  }

  /** One poll wait. Teardown ends it, and the loop stops without a new read. */
  private sleep(ms: number): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        this.sleeps.delete(end);
        resolve();
      };
      this.sleeps.add(end);
      timer = setTimeout(end, ms);
    });
  }

  private async send<T>(
    path: string,
    request: unknown,
    parse: (body: unknown) => { success: true; data: T } | { success: false },
    surface: AttributeTextSurface,
  ): Promise<AttributeFlowAnswer<T>> {
    try {
      const response = await this.auth.request(path, request);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        return {
          ok: false,
          message: attributeAnswerMessage(response.status, body, surface),
          reason: attributeAnswerReason(response.status, body),
        };
      const parsed = parse(body);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, message: previewUnavailableText(surface) };
    } catch {
      return { ok: false, message: ATTRIBUTE_OFFLINE_TEXT };
    }
  }
}
