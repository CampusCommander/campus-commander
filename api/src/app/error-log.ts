import { Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The fields of one error log entry. A PostgreSQL `detail`, `where`, or `parameters` field never
 * becomes a logged field, because it carries tenant values.
 */
export interface LoggedError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

/** The request parts that can hold a value that must never reach a log line. */
export interface LogRequest {
  body?: unknown;
  cookies?: unknown;
  headers?: Record<string, unknown>;
  params?: unknown;
  query?: unknown;
  url?: string;
}

/**
 * The protected values of one scope and whether the list holds every one of them. `complete`
 * is false when a limit stopped the walk. A field that cannot be proven free of a protected
 * value becomes empty, so an incomplete list never authorizes disclosure.
 */
export interface Protection {
  values: readonly string[];
  numbers?: readonly string[];
  complete: boolean;
}

const REDACTED = '[redacted]';
const NO_PROTECTION: Protection = { values: [], complete: true };

/** One held value. A longer value fails the walk rather than dropping out of the list. */
const MAX_VALUE_CHARS = 65_536;
const MAX_PROTECTED_VALUES = 4096;
const MAX_PROTECTED_CHARS = 1_048_576;
const MAX_SECRET_VALUES = 512;
const MAX_MESSAGE_LENGTH = 1024;
const MAX_STACK_LENGTH = 4096;
const MAX_VALUE_NODES = 4096;
const MAX_VALUE_DEPTH = 16;
const MAX_VALUE_KEYS = 1024;
/** A parser quotes a prefix of the value it rejected, so a residual prefix also fails a field. */
const PREFIX_CHECK_LENGTH = 10;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SAFE_CODE = /^[A-Za-z0-9_]+$/;

/** Credential values stay protected for the life of the process. */
const secretValues = new Set<string>();
const secretNumbers = new Set<string>();
let secretsComplete = true;

/**
 * The mark of one request. The statement layer sets it after a completed statement, and a later
 * refusal reads it (OU slice S1, design section 3.9). A suppression count covers the async branch
 * of a replayable transaction and of the principal read of `authenticate`.
 */
interface RequestMark {
  marked: boolean;
}

interface RequestScopeStore {
  request: LogRequest;
  mark: RequestMark;
  /** How many `withoutMark` callbacks enclose this async branch. The mark stays shared. */
  suppressed: number;
}

/**
 * The request of the current async call chain. A warning runs after the body parser, so it reads
 * the parsed request body at the moment it writes, not the empty body of the first middleware.
 */
const requestScope = new AsyncLocalStorage<RequestScopeStore>();

/** Run the rest of one request inside its log scope. The request starts unmarked. */
export function runWithRequest<T>(request: LogRequest, run: () => T): T {
  return requestScope.run(
    { request, mark: { marked: false }, suppressed: 0 },
    run,
  );
}

/**
 * Capture the mark of the request in this async call chain. The returned function sets it, and it
 * does nothing outside a request scope. A caller captures it when it sends a statement, so a pool
 * callback cannot mark another request (S1 design :213-216).
 *
 * The suppression of the dispatching branch is captured here, not read when the statement
 * completes. A sibling callback of the same request that is still suppressed cannot then exempt
 * completed work outside its own branch (design section 3.9).
 */
export function captureRequestMark(): () => void {
  const store = requestScope.getStore();
  if (!store) return () => undefined;
  const eligible = store.suppressed === 0;
  return () => {
    if (eligible) store.mark.marked = true;
  };
}

/** True when the request in this async call chain holds one completed statement (EC19). */
export function requestMarked(): boolean {
  return requestScope.getStore()?.mark.marked === true;
}

/**
 * Run a callback whose statements set no mark (S1 design :213-216). The suppression covers only
 * the async branch of the callback and keeps the request's mark, so a sibling statement of the
 * same request stays eligible when it completes (design section 3.9).
 */
export function withoutMark<T>(run: () => T | Promise<T>): T | Promise<T> {
  const store = requestScope.getStore();
  if (!store) return run();
  return requestScope.run({ ...store, suppressed: store.suppressed + 1 }, run);
}

interface Collector {
  values: Set<string>;
  numbers: Set<string>;
  chars: number;
  nodes: number;
  seen: WeakSet<object>;
  complete: boolean;
}

function collector(nodes = MAX_VALUE_NODES): Collector {
  return {
    values: new Set<string>(),
    numbers: new Set<string>(),
    chars: 0,
    nodes,
    seen: new WeakSet<object>(),
    complete: true,
  };
}

function addExact(state: Collector, value: string, numeric = false): void {
  const target = numeric ? state.numbers : state.values;
  if (!state.complete || value.length === 0 || target.has(value)) return;
  target.add(value);
  state.chars += value.length;
  if (
    state.values.size + state.numbers.size > MAX_PROTECTED_VALUES ||
    state.chars > MAX_PROTECTED_CHARS
  )
    state.complete = false;
}

/** Hold a text value whole, and hold each line of a multiline value on its own. */
function addText(state: Collector, value: string, numeric = false): void {
  if (!state.complete || value.length === 0) return;
  if (value.length > MAX_VALUE_CHARS) {
    state.complete = false;
    return;
  }
  // A value that is only digits is matched as a whole number, so a framing header such as
  // `content-length: 0` cannot remove the digit from an unrelated number.
  const isNumber = numeric || /^\d+$/.test(value);
  addExact(state, value, isNumber);
  if (isNumber) return;
  const trimmed = value.trim();
  if (trimmed !== value) addExact(state, trimmed);
  if (value.includes('\n'))
    for (const line of value.split('\n')) {
      addExact(state, line);
      addExact(state, line.trim());
    }
}

/**
 * Hold one text, and for a credential document each value that its bytes decode to. A parser
 * error can quote a decoded value instead of the document, so the raw text alone is not
 * complete protection. A document that looks structured and does not parse marks the walk
 * incomplete, so the registry never claims a leaf it did not collect.
 */
function collectText(
  state: Collector,
  text: string,
  depth: number,
  parseJson: boolean,
): void {
  addText(state, text);
  if (!parseJson || !state.complete || text.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const first = text.trimStart().charAt(0);
    if (first === '{' || first === '[') state.complete = false;
    return;
  }
  collectValue(state, parsed, depth + 1, true);
}

/**
 * Hold every value of one request or error field. A string leaf enters whole, so a short value
 * and a value longer than a token both match. A number enters as a number, so it matches only a
 * whole number and never the digits inside another number. A limit that stops the walk marks
 * the list incomplete; it never drops a value silently. A credential value also holds each
 * decoded leaf of its JSON text.
 */
function collectValue(
  state: Collector,
  value: unknown,
  depth: number,
  parseJson = false,
): void {
  if (!state.complete) return;
  if (depth > MAX_VALUE_DEPTH) {
    state.complete = false;
    return;
  }
  if (typeof value === 'string') {
    collectText(state, value, depth, parseJson);
    return;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    addText(state, String(value), true);
    return;
  }
  if (typeof value === 'boolean') {
    addText(state, String(value));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  if (state.nodes <= 0) {
    state.complete = false;
    return;
  }
  if (state.seen.has(value)) return;
  state.nodes -= 1;
  state.seen.add(value);
  if (Buffer.isBuffer(value)) {
    collectText(state, value.toString('utf8'), depth, parseJson);
    return;
  }
  if (ArrayBuffer.isView(value)) {
    state.complete = false;
    return;
  }
  if (value instanceof Date) {
    addText(state, value.toISOString());
    addText(state, value.toString());
    return;
  }
  if (value instanceof Error) {
    addText(state, value.name);
    addText(state, value.message);
    addText(state, value.stack ?? '');
    return;
  }
  // Only a parsed JSON object can be read key by key. Any other object may hide a value in
  // a prototype or an accessor, so the walk fails closed instead of claiming completeness.
  if (!Array.isArray(value)) {
    let prototype: unknown;
    try {
      prototype = Object.getPrototypeOf(value);
    } catch {
      state.complete = false;
      return;
    }
    if (prototype !== Object.prototype && prototype !== null) {
      state.complete = false;
      return;
    }
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    state.complete = false;
    return;
  }
  if (keys.length > MAX_VALUE_KEYS) {
    state.complete = false;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectValue(state, item, depth + 1, parseJson);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    let leaf: unknown;
    try {
      leaf = record[key];
    } catch {
      state.complete = false;
      return;
    }
    collectValue(state, leaf, depth + 1, parseJson);
  }
}

function headerTexts(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw))
    return raw.filter((item): item is string => typeof item === 'string');
  return [];
}

/** The values of one URL query string, raw and decoded. */
function collectUrlQuery(state: Collector, url: string): void {
  const start = url.indexOf('?');
  if (start < 0) return;
  for (const pair of url.slice(start + 1).split('&')) {
    if (!pair) continue;
    addText(state, pair);
    const index = pair.indexOf('=');
    if (index < 0) continue;
    const raw = pair.slice(index + 1);
    addText(state, raw);
    try {
      addText(state, decodeURIComponent(raw));
    } catch {
      // A malformed escape keeps the raw value registered.
    }
  }
}

function protectionOf(state: Collector): Protection {
  return {
    values: [...state.values],
    numbers: [...state.numbers],
    complete: state.complete,
  };
}

/**
 * The values that must never reach a log line: the body leaves, each header value, each cookie
 * value, each query and path value, and each query-string part.
 */
export function requestProtection(request: LogRequest | undefined): Protection {
  if (!request) return NO_PROTECTION;
  const state = collector();
  for (const source of [
    request.body,
    request.cookies,
    request.params,
    request.query,
  ])
    collectValue(state, source, 0);
  for (const [name, raw] of Object.entries(request.headers ?? {})) {
    const lower = name.toLowerCase();
    for (const text of headerTexts(raw)) {
      addText(state, text);
      if (lower === 'cookie')
        for (const part of text.split(';')) {
          const index = part.indexOf('=');
          addText(state, index >= 0 ? part.slice(index + 1) : part);
        }
      if (lower === 'authorization') {
        const space = text.indexOf(' ');
        if (space >= 0) addText(state, text.slice(space + 1));
      }
    }
  }
  collectUrlQuery(state, request.url ?? '');
  return protectionOf(state);
}

/**
 * Hold one credential value. A credential value of any length is held whole, and each value that
 * its JSON bytes decode to is held too.
 */
export function protectSecretValue(value: unknown): void {
  if (!secretsComplete) return;
  const state = collector(MAX_SECRET_VALUES * 8);
  collectValue(state, value, 0, true);
  if (
    !state.complete ||
    secretValues.size + secretNumbers.size + state.values.size >
      MAX_SECRET_VALUES
  ) {
    secretsComplete = false;
    secretValues.clear();
    secretNumbers.clear();
    return;
  }
  for (const text of state.values) secretValues.add(text);
  for (const text of state.numbers) secretNumbers.add(text);
}

function secretProtection(): Protection {
  return secretsComplete
    ? {
        values: [...secretValues],
        numbers: [...secretNumbers],
        complete: true,
      }
    : { values: [], complete: false };
}

function mergeProtection(left: Protection, right: Protection): Protection {
  return {
    values: [...left.values, ...right.values],
    numbers: [...(left.numbers ?? []), ...(right.numbers ?? [])],
    complete: left.complete && right.complete,
  };
}

interface Prepared {
  values: string[];
  numbers: string[];
  complete: boolean;
}

/** Deduplicate and order the values longest first, so a nested value cannot split another. */
function prepare(protection: Protection): Prepared {
  const values = [...new Set(protection.values)];
  values.sort((left, right) => right.length - left.length);
  const numbers = [...new Set(protection.numbers ?? [])];
  numbers.sort((left, right) => right.length - left.length);
  return { values, numbers, complete: protection.complete };
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A number matches only a whole number, never the digits inside another number. */
function numberPattern(value: string): RegExp {
  return new RegExp(`(?<!\\d)${escapePattern(value)}(?!\\d)`, 'g');
}

function removeValues(text: string, prepared: Prepared): string {
  let result = text;
  for (const value of prepared.values)
    if (result.includes(value)) result = result.split(value).join(REDACTED);
  for (const value of prepared.numbers)
    result = result.replace(numberPattern(value), REDACTED);
  return result;
}

/** True when a protected value, or the parser-quoted prefix of one, still sits in the text. */
function leaks(text: string, prepared: Prepared): boolean {
  const prefix = PREFIX_CHECK_LENGTH;
  for (const value of prepared.values) {
    if (text.includes(value)) return true;
    if (value.length > prefix && text.includes(value.slice(0, prefix)))
      return true;
  }
  for (const value of prepared.numbers)
    if (numberPattern(value).test(text)) return true;
  return false;
}

/** The fail-closed field value: a marker that holds no protected value, else empty. */
function failClosed(prepared: Prepared): string {
  return leaks(REDACTED, prepared) ? '' : REDACTED;
}

/** Remove text by shape: a quoted span, an opaque token, an address, or a credential. */
function redactShapes(text: string): string {
  return text
    .replace(
      /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]+/gi,
      (_match, scheme: string) => `${scheme} ${REDACTED}`,
    )
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, REDACTED)
    .replace(/[?&][^\s"'<>]+/g, (match) => `${match[0]}${REDACTED}`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED)
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      REDACTED,
    )
    .replace(/[A-Za-z0-9+/_=-]{16,}/g, REDACTED)
    .replace(/"[^"\n]{4,}"/g, `"${REDACTED}"`)
    .replace(/'[^'\n]{4,}'/g, `'${REDACTED}'`)
    .replace(/`[^`\n]{4,}`/g, `\`${REDACTED}\``);
}

function sealMessage(text: string, prepared: Prepared): string {
  if (!prepared.complete) return failClosed(prepared);
  const redacted = redactShapes(removeValues(text, prepared));
  if (leaks(redacted, prepared)) return failClosed(prepared);
  return redacted.length > MAX_MESSAGE_LENGTH
    ? `${redacted.slice(0, MAX_MESSAGE_LENGTH)}…`
    : redacted;
}

function sealName(text: string, prepared: Prepared): string {
  const cleaned = prepared.complete ? removeValues(text, prepared) : '';
  if (!cleaned || leaks(cleaned, prepared) || !SAFE_NAME.test(cleaned))
    return 'Error';
  return cleaned.slice(0, 64);
}

function sealCode(text: string, prepared: Prepared): string | undefined {
  const cleaned = prepared.complete ? removeValues(text, prepared) : '';
  if (!cleaned || leaks(cleaned, prepared) || !SAFE_CODE.test(cleaned))
    return undefined;
  return cleaned.slice(0, 32);
}

/**
 * The last contiguous run of stack frames. The error-message block sits before the frames, and
 * a message may hold a line that looks like a frame, so the block is never trusted. A stack
 * without a frame suffix keeps no stack field.
 */
function stackFrames(stack: string): string | undefined {
  const lines = stack.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim().length === 0) end -= 1;
  let start = end;
  while (start > 0 && /^\s+at\s/.test(lines[start - 1])) start -= 1;
  if (start >= end) return undefined;
  return lines.slice(start, end).join('\n');
}

function sealStack(stack: string, prepared: Prepared): string | undefined {
  if (!prepared.complete) return undefined;
  const frames = stackFrames(stack);
  if (!frames) return undefined;
  const cleaned = removeValues(frames, prepared);
  if (leaks(cleaned, prepared)) return undefined;
  return cleaned.slice(0, MAX_STACK_LENGTH);
}

/** The PostgreSQL fields of one error, whose values must not reach a line. */
function errorFieldProtection(value: Record<string, unknown>): Protection {
  const state = collector();
  for (const field of ['detail', 'where', 'parameters'])
    collectValue(state, value[field], 0);
  return protectionOf(state);
}

/**
 * Read the loggable fields of a thrown value. Only these fields leave the process, and their
 * contents pass the redaction boundary: a request value, a header, a cookie, a token, a query
 * string, or a PostgreSQL `detail`, `where`, or `parameters` value never becomes a field.
 */
export function loggedError(
  error: unknown,
  protection: Protection = NO_PROTECTION,
): LoggedError {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const prepared = prepare(
    mergeProtection(
      mergeProtection(secretProtection(), protection),
      errorFieldProtection(value),
    ),
  );
  const name = sealName(
    typeof value.name === 'string'
      ? value.name
      : error instanceof Error
        ? error.name
        : 'Error',
    prepared,
  );
  const message = sealMessage(
    typeof value.message === 'string'
      ? value.message
      : typeof error === 'string'
        ? error
        : 'Non-error value thrown.',
    prepared,
  );
  const code =
    typeof value.code === 'string' ? sealCode(value.code, prepared) : undefined;
  const stack =
    typeof value.stack === 'string'
      ? sealStack(value.stack, prepared)
      : undefined;
  return {
    name,
    message,
    ...(code !== undefined ? { code } : {}),
    ...(stack ? { stack } : {}),
  };
}

/** The protection of the request in this async call chain, if the chain runs inside one. */
function currentProtection(): Protection {
  const store = requestScope.getStore();
  return store ? requestProtection(store.request) : NO_PROTECTION;
}

/** The JSON line that one swallowed-promise warning writes, without the logger prefix. */
export function swallowedErrorLine(
  error: unknown,
  correlationId?: string,
): string {
  return JSON.stringify({
    ...(correlationId ? { correlationId } : {}),
    ...loggedError(error, currentProtection()),
  });
}

/** One warning for a rejected promise whose caller does not report the failure. */
export function logSwallowedError(
  context: string,
  error: unknown,
  correlationId?: string,
  logger: Pick<Logger, 'warn'> = new Logger(context),
): void {
  logger.warn(swallowedErrorLine(error, correlationId));
}

/** The line that a failed API startup writes. The operator phrase stays first. */
export function startupFailure(error: unknown): string {
  return `API startup failed ${JSON.stringify(loggedError(error))}`;
}
