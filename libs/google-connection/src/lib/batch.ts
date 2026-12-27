import { randomUUID } from 'node:crypto';
import { GoogleConnectionError, googlePartAllowed } from './provider';

/**
 * Google multipart batch service. One call sends many API calls of one resource type.
 * Each call resolves on its own. Retries and next pages go into later batches.
 * Decisions: docs/superpowers/specs/2026-10-07-google-batch-service-decisions.md
 */

export type BatchMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One Google API call inside a multipart batch. */
export interface BatchRequest {
  /** Caller key, unique within one call. It never enters a multipart header. */
  readonly id: string;
  readonly method: BatchMethod;
  /** API-relative path, for example `/admin/directory/v1/customer/C01/devices/chromeos/abc`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean>>;
  /** JSON body. Only POST, PUT, and PATCH carry one. */
  readonly body?: unknown;
  /** Part headers. The service reserves every `Content-*` name. */
  readonly headers?: Readonly<Record<string, string>>;
}

export type BatchFailureKind =
  | 'not-found'
  | 'quota'
  | 'transient'
  | 'auth'
  | 'rejected'
  | 'invalid-response'
  | 'aborted';

/** Retries already performed for one request, by kind. */
export interface BatchAttempts {
  quota: number;
  transient: number;
}

export interface BatchFailure {
  kind: BatchFailureKind;
  /** HTTP status of the part or the outer response. 0 when no HTTP status exists. */
  status: number;
  /** Google `error.errors[0].reason`, a token mint code, or a service reason. */
  reason: string | null;
  attempts: BatchAttempts;
  body: unknown;
}

export interface BatchResult<T> {
  /** Caller ID to parsed pages, in page order. */
  succeeded: Map<string, T[]>;
  failed: Map<string, BatchFailure>;
}

export interface BatchHttpResponse {
  status?: number;
  headers?: unknown;
  data: unknown;
}

/** The only client surface the service uses. `OAuth2Client` satisfies it. */
export interface BatchHttpClient {
  request(options: {
    url: string;
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    responseType: 'text';
  }): Promise<BatchHttpResponse>;
}

export interface BatchOptions {
  initialDelayMs: number;
  multiplier: number;
  maxDelayMs: number;
  maxQuotaRetries: number;
  maxTransientRetries: number;
  honorRetryAfter: boolean;
  batchSize: number;
  maxInFlight: number;
  maxPages: number;
  retryUnsafeWrites: boolean;
  /**
   * End the call when one quota stall runs longer than this many milliseconds.
   * A quota answer starts the stall clock. A resolved request stops it.
   * Unset keeps `maxQuotaRetries` and the waits of today.
   */
  quotaTimeLimitMs?: number;
  /**
   * Handle the quota parts of one answer after all its other parts and its missing parts.
   * `quotaTimeLimitMs` fails every open request of the call, so without this flag a quota part
   * that ends the limit also fails a request that a later part of the same answer resolves.
   * Unset keeps the order of the answer.
   */
  quotaPartsLast?: boolean;
}

export const BATCH_SIZE_LIMIT = 250;
export const TOKEN_RENEWAL_MS = 45 * 60_000;
/** Failure reason of a request that the quota time limit stopped (J14). */
export const QUOTA_TIME_LIMIT_REASON = 'quota-time-limit';
/** J13: a hinted quota wait spreads by up to 10 percent of its capped value. */
export const QUOTA_HINT_JITTER = 0.1;
export const BATCH_DEFAULTS: Readonly<BatchOptions> = Object.freeze({
  initialDelayMs: 1_000,
  multiplier: 2,
  maxDelayMs: 60_000,
  maxQuotaRetries: 25,
  maxTransientRetries: 10,
  honorRetryAfter: true,
  batchSize: BATCH_SIZE_LIMIT,
  maxInFlight: 1,
  maxPages: 10_000,
  retryUnsafeWrites: false,
});

export type BatchOutcome<T> =
  | { kind: 'success'; page: T; pageIndex: number; hasNextPage: boolean }
  | { kind: 'retry'; failure: BatchFailure; retryInMs: number }
  | { kind: 'failed'; failure: BatchFailure };

export interface BatchResponseEvent<T> {
  id: string;
  /** The request as sent, with `pageToken` for a later page. */
  request: BatchRequest;
  /** Retries so far on the current page, including a retry this event schedules. */
  attempts: BatchAttempts;
  /** Part status, outer status for a batch-level answer, or 0 without HTTP. */
  status: number;
  outcome: BatchOutcome<T>;
}

export interface BatchRoundEvent {
  round: number;
  sentCount: number;
  /** Outer HTTP status, or 0 without HTTP. */
  outerStatus: number;
  durationMs: number;
  /** Requests still unresolved after this round. */
  pending: number;
}

export interface BatchCall<T> {
  /** For example `https://www.googleapis.com/batch/admin/directory_v1`. */
  batchUrl: string;
  requests: readonly BatchRequest[];
  /** Parse one page. A throw fails that request with `invalid-response`. */
  parse(body: unknown, request: BatchRequest): T;
  /** Mint a client with a fresh token on every call. */
  getClient(signal: AbortSignal): Promise<BatchHttpClient>;
  signal: AbortSignal;
  options?: Partial<BatchOptions>;
  /** The success `page` is shared with the result. Every other event field is a copy. */
  onResponse?(event: BatchResponseEvent<T>): void | Promise<void>;
  onBatch?(event: BatchRoundEvent): void | Promise<void>;
  /**
   * Called with the request IDs right before the multipart request leaves the worker.
   * A request that resolves while this hook runs does not leave.
   */
  onSend?(requestIds: readonly string[]): void | Promise<void>;
}

export type BatchServiceErrorCode =
  | 'invalid-request'
  | 'invalid-option'
  | 'malformed-response'
  | 'outer-rejected';

/** A defect in the caller input or the service. Google conditions never throw this. */
export class BatchServiceError extends Error {
  readonly code: BatchServiceErrorCode;

  constructor(code: BatchServiceErrorCode, message: string) {
    super(message);
    this.name = 'BatchServiceError';
    this.code = code;
  }
}

const METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);
const BODY_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH']);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Printable ASCII without spaces. The query travels in `query`. */
const PART_PATH = /^\/[!-~]*$/;
/** Depth bound of the cause search, because a cause can point to itself. */
const CAUSE_DEPTH_LIMIT = 5;

/**
 * True when a response size limit error is this failure or one of its causes. node-fetch marks
 * its error with `type: 'max-size'`, and gaxios carries it in `cause`.
 */
function exceedsResponseLimit(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= CAUSE_DEPTH_LIMIT; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if ((current as { type?: unknown }).type === 'max-size') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function invalidRequest(message: string): BatchServiceError {
  return new BatchServiceError('invalid-request', message);
}

/** Reject requests that collide on ID or would break the multipart body. */
export function validateRequests(requests: readonly BatchRequest[]): void {
  const seen = new Set<string>();
  for (const request of requests) {
    if (typeof request.id !== 'string' || request.id === '')
      throw invalidRequest('Every request needs a non-empty id.');
    if (seen.has(request.id))
      throw invalidRequest(
        `Request id ${JSON.stringify(request.id)} appears twice.`,
      );
    seen.add(request.id);
    if (!METHODS.has(request.method))
      throw invalidRequest(
        `Request ${JSON.stringify(request.id)} has an unsupported method.`,
      );
    if (
      !PART_PATH.test(request.path) ||
      request.path.startsWith('//') ||
      /[?#]/.test(request.path)
    )
      throw invalidRequest(
        `Request ${JSON.stringify(request.id)} needs an API-relative path without a query.`,
      );
    if (!googlePartAllowed(request.method, request.path))
      throw invalidRequest(
        `Request ${JSON.stringify(request.id)} names a path the part allowlist refuses.`,
      );
    if (request.body !== undefined && !BODY_METHODS.has(request.method))
      throw invalidRequest(
        `Request ${JSON.stringify(request.id)} sends a body with ${request.method}.`,
      );
    for (const value of Object.values(request.query ?? {}))
      if (typeof value === 'number' && !Number.isFinite(value))
        throw invalidRequest(
          `Request ${JSON.stringify(request.id)} has a non-finite query value.`,
        );
    for (const [name, value] of Object.entries(request.headers ?? {}))
      if (
        !HEADER_NAME.test(name) ||
        /^content-/i.test(name) ||
        /[\r\n]/.test(value)
      )
        throw invalidRequest(
          `Request ${JSON.stringify(request.id)} has an invalid header ${JSON.stringify(name)}.`,
        );
  }
}

/** Merge overrides onto the defaults and reject values out of range. */
export function resolveOptions(
  overrides: Partial<BatchOptions> = {},
): BatchOptions {
  const options: BatchOptions = { ...BATCH_DEFAULTS, ...overrides };
  const whole = (
    name: keyof BatchOptions,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ) => {
    const value = options[name];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    )
      throw new BatchServiceError(
        'invalid-option',
        `${name} must be an integer from ${min} to ${max}.`,
      );
  };
  whole('batchSize', 1, BATCH_SIZE_LIMIT);
  whole('maxInFlight', 1);
  whole('maxPages', 1);
  whole('maxQuotaRetries', 0);
  whole('maxTransientRetries', 0);
  whole('initialDelayMs', 0);
  whole('maxDelayMs', 0);
  if (options.quotaTimeLimitMs !== undefined) whole('quotaTimeLimitMs', 1);
  if (!Number.isFinite(options.multiplier) || options.multiplier < 1)
    throw new BatchServiceError(
      'invalid-option',
      'multiplier must be a finite number of at least 1.',
    );
  return options;
}

/** Serialize parts in the format of the Google batch guide. */
export function buildMultipartBody(
  parts: readonly { contentId: string; request: BatchRequest }[],
  boundary: string,
): string {
  return (
    parts
      .map(({ contentId, request }) => {
        const query = new URLSearchParams(
          Object.entries(request.query ?? {}).map(
            ([name, value]): [string, string] => [name, String(value)],
          ),
        ).toString();
        const lines = [
          `--${boundary}`,
          'Content-Type: application/http',
          `Content-ID: <${contentId}>`,
          '',
          `${request.method} ${request.path}${query ? `?${query}` : ''}`,
        ];
        for (const [name, value] of Object.entries(request.headers ?? {}))
          lines.push(`${name}: ${value}`);
        if (request.body === undefined) lines.push('');
        else
          lines.push(
            'Content-Type: application/json; charset=UTF-8',
            '',
            JSON.stringify(request.body),
          );
        return `${lines.join('\r\n')}\r\n`;
      })
      .join('') + `--${boundary}--\r\n`
  );
}

export interface BatchPartResponse {
  contentId: string;
  status: number;
  /** Part headers with lower-case names. */
  headers: Readonly<Record<string, string>>;
  /** Parsed JSON, the text when the body is not JSON, or null when empty. */
  body: unknown;
}

function malformed(message: string): BatchServiceError {
  return new BatchServiceError('malformed-response', message);
}

function splitOnce(text: string, separator: string): [string, string] | null {
  const index = text.indexOf(separator);
  return index < 0
    ? null
    : [text.slice(0, index), text.slice(index + separator.length)];
}

/** Parse JSON. Keep other text as a string. Return null for an empty body. */
export function decodeBody(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

/** Split a multipart/mixed batch reply into its HTTP parts. */
export function parseMultipartResponse(
  contentType: string,
  text: string,
): BatchPartResponse[] {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || !/^multipart\//i.test(contentType.trim()))
    throw malformed('The batch response is not multipart.');
  const parts: BatchPartResponse[] = [];
  for (const section of text
    .replace(/\r\n/g, '\n')
    .split(`--${boundary}`)
    .slice(1)) {
    if (section.startsWith('--')) break;
    if (section.trim() === '') continue;
    const envelope = splitOnce(section.replace(/^\n/, ''), '\n\n');
    const contentId = envelope
      ? /^content-id:\s*<response-([^>]+)>\s*$/im.exec(envelope[0])?.[1]
      : undefined;
    if (!envelope || !contentId)
      throw malformed('A batch response part has no Content-ID.');
    const message = splitOnce(envelope[1], '\n\n') ?? [envelope[1], ''];
    const [statusLine = '', ...headerLines] = message[0].split('\n');
    const status = Number(/^HTTP\/\d(?:\.\d)? (\d{3})\b/.exec(statusLine)?.[1]);
    if (!Number.isInteger(status))
      throw malformed(`Batch response part ${contentId} has no HTTP status.`);
    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon > 0)
        headers[line.slice(0, colon).trim().toLowerCase()] = line
          .slice(colon + 1)
          .trim();
    }
    parts.push({ contentId, status, headers, body: decodeBody(message[1]) });
  }
  return parts;
}

/** gaxios 7 returns a Headers instance. Test doubles return a plain object. */
export function headerValue(
  headers: unknown,
  name: string,
): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const lookup = (headers as { get?: unknown }).get;
  if (typeof lookup === 'function') {
    const value: unknown = lookup.call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name.toLowerCase() && typeof value === 'string')
      return value;
  return undefined;
}

const QUOTA_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
]);

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);

export type PartKind =
  | 'success'
  | 'not-found'
  | 'quota'
  | 'transient'
  | 'auth'
  | 'rejected';

/** Read `error.errors[0].reason`, or `error.status` from newer Google APIs. */
export function googleReason(body: unknown): string | null {
  const error =
    body !== null && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined;
  if (error === null || typeof error !== 'object') return null;
  const errors = (error as { errors?: unknown }).errors;
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
  const reason =
    first !== null && typeof first === 'object'
      ? (first as { reason?: unknown }).reason
      : undefined;
  if (typeof reason === 'string') return reason;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'string' ? status : null;
}

/** Classify one HTTP answer. B6 in the decision record holds the table. */
export function classifyStatus(
  status: number,
  body: unknown,
): { kind: PartKind; reason: string | null } {
  if (status >= 200 && status < 300) return { kind: 'success', reason: null };
  const reason = googleReason(body);
  if (status === 404) return { kind: 'not-found', reason };
  if (
    status === 429 ||
    (status === 403 && reason !== null && QUOTA_REASONS.has(reason))
  )
    return { kind: 'quota', reason };
  if (
    TRANSIENT_STATUSES.has(status) ||
    (status === 403 && reason === 'backendError')
  )
    return { kind: 'transient', reason };
  if (status === 401 || status === 403) return { kind: 'auth', reason };
  return { kind: 'rejected', reason };
}

/** Read a Retry-After value in seconds or as an HTTP date. */
export function retryAfterMs(
  value: string | undefined,
  now: number,
): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

/** Exponential backoff with full jitter. `retry` is 1 for the first retry. */
export function backoffDelay(
  retry: number,
  options: Pick<BatchOptions, 'initialDelayMs' | 'multiplier' | 'maxDelayMs'>,
  random: () => number,
): number {
  const ceiling = Math.min(
    options.maxDelayMs,
    options.initialDelayMs * options.multiplier ** (retry - 1),
  );
  return Math.floor(random() * ceiling);
}

/** Read a non-empty `nextPageToken` before the caller parser runs. */
export function nextPageToken(body: unknown): string | null {
  const token =
    body !== null && typeof body === 'object'
      ? (body as { nextPageToken?: unknown }).nextPageToken
      : undefined;
  return typeof token === 'string' && token !== '' ? token : null;
}

export interface GoogleBatchServiceOptions {
  /** Wait for a delay. Resolve early, without throwing, when the signal aborts. */
  sleep?(milliseconds: number, signal: AbortSignal): Promise<void>;
  now?(): number;
  /** A number from 0 up to 1, for full jitter. */
  random?(): number;
}

interface Clock {
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
  now(): number;
  random(): number;
}

/** One caller request while it is unresolved. */
interface Entry<T> {
  readonly request: BatchRequest;
  pageToken: string | null;
  pages: T[];
  attempts: BatchAttempts;
  dueAt: number;
  inFlight: boolean;
}

function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** B11: hooks observe copies, so a mutating hook cannot change a request. */
function eventRequest(request: BatchRequest): BatchRequest {
  return Object.freeze({
    ...request,
    ...(request.query ? { query: Object.freeze({ ...request.query }) } : {}),
    ...(request.headers
      ? { headers: Object.freeze({ ...request.headers }) }
      : {}),
  });
}

function sentRequest<T>(entry: Entry<T>): BatchRequest {
  if (entry.pageToken === null) return entry.request;
  return {
    ...entry.request,
    query: { ...entry.request.query, pageToken: entry.pageToken },
  };
}

/** gaxios attaches the HTTP answer to a thrown error as `error.response`. */
function responseOf(error: unknown): BatchHttpResponse | undefined {
  const response =
    error !== null && typeof error === 'object'
      ? (error as { response?: unknown }).response
      : undefined;
  return response !== null && typeof response === 'object'
    ? (response as BatchHttpResponse)
    : undefined;
}

/** The queue and state of one `execute` call. */
class BatchRun<T> {
  private readonly call: BatchCall<T>;
  private readonly options: BatchOptions;
  private readonly clock: Clock;
  private readonly pending = new Map<string, Entry<T>>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly result: BatchResult<T> = {
    succeeded: new Map(),
    failed: new Map(),
  };
  private client: BatchHttpClient | null = null;
  private mintedAt = 0;
  private round = 0;
  private sequence = 0;
  private fatal: { error: unknown } | null = null;
  /** Start of the running quota stall, or null while no stall runs (J13). */
  private quotaStalledAt: number | null = null;

  constructor(call: BatchCall<T>, options: BatchOptions, clock: Clock) {
    this.call = call;
    this.options = options;
    this.clock = clock;
    const start = clock.now();
    for (const request of call.requests)
      this.pending.set(request.id, {
        request,
        pageToken: null,
        pages: [],
        attempts: { quota: 0, transient: 0 },
        dueAt: start,
        inFlight: false,
      });
  }

  async run(): Promise<BatchResult<T>> {
    try {
      while (this.pending.size > 0 && this.fatal === null) {
        if (this.call.signal.aborted) {
          // Requests in flight settle first. Whatever is still pending fails as aborted.
          await this.settle();
          this.abortPending();
          break;
        }
        const due = this.dueEntries();
        if (due.length === 0) {
          await this.waitForProgress();
          continue;
        }
        const client = await this.ensureClient();
        if (client !== null) {
          // The quota time limit can fail a due entry while the token mints.
          // A failed entry must never reach the transport.
          const live = due.filter((entry) =>
            this.pending.has(entry.request.id),
          );
          if (live.length > 0) this.launch(live, client);
        }
      }
    } finally {
      await this.settle();
    }
    if (this.fatal !== null) throw this.fatal.error;
    return this.result;
  }

  /** Requests due now, in caller order, up to one batch. Empty when no send slot is free. */
  private dueEntries(): Entry<T>[] {
    if (this.inFlight.size >= this.options.maxInFlight) return [];
    const now = this.clock.now();
    const due: Entry<T>[] = [];
    for (const entry of this.pending.values()) {
      if (entry.inFlight || entry.dueAt > now) continue;
      due.push(entry);
      if (due.length === this.options.batchSize) break;
    }
    return due;
  }

  /** Mint at the start and again 45 minutes after the last mint. A mint failure fails waiting requests. */
  private async ensureClient(): Promise<BatchHttpClient | null> {
    if (
      this.client !== null &&
      this.clock.now() - this.mintedAt < TOKEN_RENEWAL_MS
    )
      return this.client;
    try {
      this.client = await this.call.getClient(this.call.signal);
      this.mintedAt = this.clock.now();
      return this.client;
    } catch (error) {
      if (this.call.signal.aborted) return null;
      const code =
        error !== null && typeof error === 'object'
          ? (error as { code?: unknown }).code
          : undefined;
      for (const entry of [...this.pending.values()])
        if (!entry.inFlight)
          await this.resolveFailure(
            entry,
            {
              kind: 'auth',
              status: 0,
              reason: typeof code === 'string' ? code : null,
              body: null,
            },
            false,
          );
      return null;
    }
  }

  private launch(entries: Entry<T>[], client: BatchHttpClient): void {
    for (const entry of entries) entry.inFlight = true;
    const task: Promise<void> = this.send(entries, client)
      .catch((error: unknown) => {
        this.fatal ??= { error };
      })
      .finally(() => {
        for (const entry of entries) entry.inFlight = false;
        this.inFlight.delete(task);
      });
    this.inFlight.add(task);
  }

  private async send(
    entries: Entry<T>[],
    client: BatchHttpClient,
  ): Promise<void> {
    // The quota time limit can fail an entry during an awaited preparation step.
    // A failed entry must never reach the transport, so recheck after every await.
    const live = entries.filter((entry) => this.pending.has(entry.request.id));
    if (live.length === 0) return;
    // Allocate the round and the Content-IDs before the caller hook, as always:
    // a hook that resumes late must not renumber a concurrent send.
    const round = ++this.round;
    const allocated = live.map((entry) => ({
      entry,
      contentId: `cc-${++this.sequence}`,
      request: sentRequest(entry),
    }));
    const started = this.clock.now();
    // The caller learns which requests left the worker before any part of them can answer.
    await this.call.onSend?.(live.map((entry) => entry.request.id));
    // The limit can fail an entry inside the hook. Drop it before the transport,
    // and build the body only from the entries that still own their result.
    const sent = allocated.filter((part) =>
      this.pending.has(part.entry.request.id),
    );
    if (sent.length === 0) return;
    const byContentId = new Map<string, Entry<T>>(
      sent.map((part) => [part.contentId, part.entry]),
    );
    const parts = sent.map(({ contentId, request }) => ({
      contentId,
      request,
    }));
    const boundary = `batch_${randomUUID()}`;
    let response: BatchHttpResponse | undefined;
    let failure: unknown;
    try {
      response = await client.request({
        url: this.call.batchUrl,
        method: 'POST',
        headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
        body: buildMultipartBody(parts, boundary),
        responseType: 'text',
      });
    } catch (error) {
      failure = error;
      response = responseOf(error);
    }
    const status =
      typeof response?.status === 'number'
        ? response.status
        : failure === undefined
          ? 200
          : 0;
    if (
      failure === undefined &&
      response !== undefined &&
      status >= 200 &&
      status < 300
    )
      await this.resolveParts(byContentId, response);
    else {
      // An aborted send leaves its requests pending. The run loop fails them as aborted.
      if (failure !== undefined && this.call.signal.aborted) return;
      await this.outerFailure(
        sent.map((part) => part.entry),
        status,
        response,
        failure,
      );
    }
    await this.reportRound(round, sent.length, status, started);
  }

  /** B7: classify an outer answer that carries no parts. */
  private async outerFailure(
    entries: Entry<T>[],
    status: number,
    response: BatchHttpResponse | undefined,
    failure: unknown,
  ): Promise<void> {
    // The request allowlist and service defects are not Google conditions.
    if (
      failure instanceof GoogleConnectionError ||
      failure instanceof BatchServiceError
    )
      throw failure;
    // The client ends a chunked or a gzip answer above its limit with a `max-size` cause.
    if (failure !== undefined && exceedsResponseLimit(failure))
      throw new BatchServiceError(
        'malformed-response',
        'The batch answer is above the response limit.',
      );
    // A transport error such as gaxios's maxContentLength carries the 2xx response it cut short.
    if (failure !== undefined && status >= 200 && status < 300)
      throw new BatchServiceError(
        'malformed-response',
        `The batch transport failed after HTTP ${status}: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
    if (status === 0) {
      const code =
        failure !== null && typeof failure === 'object'
          ? (failure as { code?: unknown }).code
          : undefined;
      for (const entry of entries)
        await this.retryOrFail(
          entry,
          'transient',
          0,
          typeof code === 'string' ? code : 'network',
          null,
          undefined,
        );
      return;
    }
    const body =
      typeof response?.data === 'string'
        ? decodeBody(response.data)
        : (response?.data ?? null);
    const { kind, reason } = classifyStatus(status, body);
    if (kind === 'quota' || kind === 'transient') {
      const retryAfter = headerValue(response?.headers, 'retry-after');
      for (const entry of entries)
        await this.retryOrFail(entry, kind, status, reason, body, retryAfter);
      return;
    }
    if (kind === 'auth') {
      for (const entry of entries)
        await this.resolveFailure(entry, { kind, status, reason, body }, true);
      return;
    }
    throw new BatchServiceError(
      'outer-rejected',
      `The batch endpoint answered HTTP ${status}.`,
    );
  }

  private async resolveParts(
    byContentId: Map<string, Entry<T>>,
    response: BatchHttpResponse,
  ): Promise<void> {
    const parts = parseMultipartResponse(
      headerValue(response.headers, 'content-type') ?? '',
      String(response.data ?? ''),
    );
    const answered = new Set<string>();
    const quotaParts: [Entry<T>, BatchPartResponse][] = [];
    for (const part of parts) {
      const entry = byContentId.get(part.contentId);
      if (entry === undefined || answered.has(part.contentId)) continue;
      answered.add(part.contentId);
      if (
        this.options.quotaPartsLast === true &&
        classifyStatus(part.status, part.body).kind === 'quota'
      )
        quotaParts.push([entry, part]);
      else await this.resolvePart(entry, part);
    }
    for (const [contentId, entry] of byContentId)
      if (!answered.has(contentId))
        await this.retryOrFail(
          entry,
          'transient',
          0,
          'missing-part',
          null,
          undefined,
        );
    for (const [entry, part] of quotaParts) await this.resolvePart(entry, part);
  }

  private async resolvePart(
    entry: Entry<T>,
    part: BatchPartResponse,
  ): Promise<void> {
    // The quota time limit may have failed this entry while its batch was in flight.
    if (!this.pending.has(entry.request.id)) return;
    const { kind, reason } = classifyStatus(part.status, part.body);
    if (kind === 'success') {
      await this.acceptPage(entry, part);
      return;
    }
    if (kind === 'quota' || kind === 'transient') {
      await this.retryOrFail(
        entry,
        kind,
        part.status,
        reason,
        part.body,
        part.headers['retry-after'],
      );
      return;
    }
    await this.resolveFailure(
      entry,
      { kind, status: part.status, reason, body: part.body },
      true,
    );
  }

  private async acceptPage(
    entry: Entry<T>,
    part: BatchPartResponse,
  ): Promise<void> {
    const request = sentRequest(entry);
    const attempts = { ...entry.attempts };
    const token = nextPageToken(part.body);
    let page: T;
    try {
      page = this.call.parse(part.body, request);
    } catch {
      await this.resolveFailure(
        entry,
        {
          kind: 'invalid-response',
          status: part.status,
          reason: 'parse-failed',
          body: part.body,
        },
        true,
      );
      return;
    }
    if (token !== null && entry.pages.length + 1 >= this.options.maxPages) {
      await this.resolveFailure(
        entry,
        {
          kind: 'invalid-response',
          status: part.status,
          reason: 'page-limit',
          body: null,
        },
        true,
      );
      return;
    }
    entry.pages.push(page);
    const pageIndex = entry.pages.length - 1;
    if (token === null) {
      this.pending.delete(entry.request.id);
      this.result.succeeded.set(entry.request.id, entry.pages);
      // J13: a success resolves the request, so it stops the stall clock.
      this.quotaStalledAt = null;
    } else {
      entry.pageToken = token;
      entry.attempts = { quota: 0, transient: 0 };
      entry.dueAt = this.clock.now();
    }
    await this.call.onResponse?.({
      id: entry.request.id,
      request: eventRequest(request),
      attempts,
      status: part.status,
      outcome: {
        kind: 'success',
        page,
        pageIndex,
        hasNextPage: token !== null,
      },
    });
  }

  private async retryOrFail(
    entry: Entry<T>,
    kind: 'quota' | 'transient',
    status: number,
    reason: string | null,
    body: unknown,
    retryAfter: string | undefined,
  ): Promise<void> {
    // The quota time limit may have failed this entry while its batch was in flight.
    if (!this.pending.has(entry.request.id)) return;
    const timeLimit =
      kind === 'quota' ? this.options.quotaTimeLimitMs : undefined;
    const limit =
      kind === 'quota'
        ? this.options.maxQuotaRetries
        : this.options.maxTransientRetries;
    const unsafe =
      kind === 'transient' &&
      entry.request.method === 'POST' &&
      !this.options.retryUnsafeWrites;
    if (unsafe || (timeLimit === undefined && entry.attempts[kind] >= limit)) {
      await this.resolveFailure(entry, { kind, status, reason, body }, true);
      return;
    }
    const retry = entry.attempts[kind] + 1;
    const hinted = this.options.honorRetryAfter
      ? retryAfterMs(retryAfter, this.clock.now())
      : null;
    const retryInMs =
      hinted === null
        ? backoffDelay(retry, this.options, this.clock.random)
        : timeLimit === undefined
          ? Math.min(hinted, this.options.maxDelayMs)
          : this.hintedQuotaDelay(hinted);
    if (timeLimit !== undefined) {
      // J13, J14: the stall clock covers the whole call. The retry must fall inside it.
      const now = this.clock.now();
      this.quotaStalledAt ??= now;
      if (now + retryInMs > this.quotaStalledAt + timeLimit) {
        // The refused retry never happens, so it does not count as an attempt.
        await this.failQuotaStall();
        return;
      }
    }
    entry.attempts[kind] += 1;
    entry.dueAt = this.clock.now() + retryInMs;
    const attempts = { ...entry.attempts };
    await this.call.onResponse?.({
      id: entry.request.id,
      request: eventRequest(sentRequest(entry)),
      attempts,
      status,
      outcome: {
        kind: 'retry',
        failure: { kind, status, reason, attempts, body },
        retryInMs,
      },
    });
  }

  /** J13: cap a hinted quota wait, then spread it by up to 10 percent. */
  private hintedQuotaDelay(hintedMs: number): number {
    const capped = Math.min(hintedMs, this.options.maxDelayMs);
    return (
      capped + Math.floor(this.clock.random() * capped * QUOTA_HINT_JITTER)
    );
  }

  /**
   * J14: a stall that reaches the limit fails every unresolved request of the call.
   * The transition is irrevocable: every entry leaves `pending` and gets its failure
   * before any observer runs, so a late answer cannot land or schedule a retry.
   */
  private async failQuotaStall(): Promise<void> {
    const failures: { entry: Entry<T>; failure: BatchFailure }[] = [];
    for (const entry of [...this.pending.values()]) {
      const failure: BatchFailure = {
        kind: 'quota',
        status: 0,
        reason: QUOTA_TIME_LIMIT_REASON,
        attempts: { ...entry.attempts },
        body: null,
      };
      this.pending.delete(entry.request.id);
      this.result.failed.set(entry.request.id, failure);
      failures.push({ entry, failure });
    }
    // A resolved request stops the stall clock, and the limit resolves every one.
    this.quotaStalledAt = null;
    for (const { entry, failure } of failures)
      await this.notifyFailure(entry, failure);
  }

  private async resolveFailure(
    entry: Entry<T>,
    failure: Omit<BatchFailure, 'attempts'>,
    notify: boolean,
  ): Promise<void> {
    // The quota time limit may have failed this entry already.
    if (!this.pending.has(entry.request.id)) return;
    const final: BatchFailure = { ...failure, attempts: { ...entry.attempts } };
    this.pending.delete(entry.request.id);
    // J13: a final failure resolves the request, so it stops the stall clock.
    this.quotaStalledAt = null;
    this.result.failed.set(entry.request.id, final);
    if (notify) await this.notifyFailure(entry, final);
  }

  private async notifyFailure(
    entry: Entry<T>,
    failure: BatchFailure,
  ): Promise<void> {
    await this.call.onResponse?.({
      id: entry.request.id,
      request: eventRequest(sentRequest(entry)),
      attempts: { ...failure.attempts },
      status: failure.status,
      outcome: {
        kind: 'failed',
        failure: { ...failure, attempts: { ...failure.attempts } },
      },
    });
  }

  private async reportRound(
    round: number,
    sentCount: number,
    outerStatus: number,
    started: number,
  ): Promise<void> {
    await this.call.onBatch?.({
      round,
      sentCount,
      outerStatus,
      durationMs: this.clock.now() - started,
      pending: this.pending.size,
    });
  }

  /** Wait for a send to finish or for the earliest retry to come due. */
  private async waitForProgress(): Promise<void> {
    const waits: Promise<unknown>[] = [...this.inFlight];
    const wake = new AbortController();
    if (this.inFlight.size < this.options.maxInFlight) {
      let earliest = Number.POSITIVE_INFINITY;
      for (const entry of this.pending.values())
        if (!entry.inFlight && entry.dueAt < earliest) earliest = entry.dueAt;
      if (earliest !== Number.POSITIVE_INFINITY)
        waits.push(
          this.clock.sleep(
            Math.max(0, earliest - this.clock.now()),
            AbortSignal.any([this.call.signal, wake.signal]),
          ),
        );
    }
    if (waits.length === 0) return;
    try {
      await Promise.race(waits);
    } finally {
      wake.abort();
    }
  }

  private abortPending(): void {
    for (const entry of [...this.pending.values()]) {
      this.pending.delete(entry.request.id);
      this.result.failed.set(entry.request.id, {
        kind: 'aborted',
        status: 0,
        reason: null,
        attempts: { ...entry.attempts },
        body: null,
      });
    }
  }

  private async settle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }
}

/**
 * Send Google API calls of one resource type through a multipart batch endpoint.
 * Every request resolves on its own. Retries and next pages go into later batches.
 */
export class GoogleBatchService {
  private readonly clock: Clock;

  constructor(options: GoogleBatchServiceOptions = {}) {
    this.clock = {
      sleep: options.sleep ?? abortableSleep,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    };
  }

  /** Run until every request resolves. Rejects only on a caller or service defect. */
  async execute<T>(call: BatchCall<T>): Promise<BatchResult<T>> {
    validateRequests(call.requests);
    const options = resolveOptions(call.options);
    return new BatchRun(call, options, this.clock).run();
  }
}
