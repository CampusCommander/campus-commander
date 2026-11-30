import { Logger } from '@nestjs/common';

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

const REDACTED = '[redacted]';
/** A shorter value is a word, not a token, a body value, or a credential. */
const MIN_PROTECTED_LENGTH = 4;
/** A longer value is truncated into tokens instead of held whole in the registry. */
const MAX_PROTECTED_LENGTH = 512;
const MAX_SECRET_VALUES = 64;
const MAX_REQUEST_VALUES = 512;
const MAX_MESSAGE_LENGTH = 1024;
const MAX_STACK_LENGTH = 4096;
const MAX_VALUE_NODES = 200;
const MAX_VALUE_DEPTH = 5;
const MAX_VALUE_KEYS = 50;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SAFE_CODE = /^[A-Za-z0-9_]+$/;

/**
 * Values that must never reach a log line, with the credential registry first and the recent
 * request registry second. Both lists are bounded and drop their oldest value first (LRU).
 */
const secretValues: string[] = [];
const requestValues: string[] = [];

function remember(
  values: string[],
  value: string,
  limit: number,
  minimum = MIN_PROTECTED_LENGTH,
): void {
  if (value.length < minimum || value.length > MAX_PROTECTED_LENGTH) return;
  const index = values.indexOf(value);
  if (index >= 0) values.splice(index, 1);
  values.push(value);
  while (values.length > limit) values.shift();
}

/** Collect the string leaves of a value with bounded depth, breadth, and length. */
function collectStrings(
  value: unknown,
  into: string[],
  state: { nodes: number; seen: WeakSet<object> },
  depth = 0,
): void {
  if (state.nodes <= 0 || depth > MAX_VALUE_DEPTH) return;
  if (typeof value === 'string') {
    if (
      value.length >= MIN_PROTECTED_LENGTH &&
      value.length <= MAX_PROTECTED_LENGTH
    )
      into.push(value);
    state.nodes -= 1;
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  if (state.seen.has(value) || ArrayBuffer.isView(value)) return;
  state.seen.add(value);
  state.nodes -= 1;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (state.nodes <= 0) return;
      collectStrings(item, into, state, depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  let keys = 0;
  for (const key of Object.keys(record)) {
    if (state.nodes <= 0 || keys >= MAX_VALUE_KEYS) return;
    keys += 1;
    collectStrings(record[key], into, state, depth + 1);
  }
}

function freshState(): { nodes: number; seen: WeakSet<object> } {
  return { nodes: MAX_VALUE_NODES, seen: new WeakSet<object>() };
}

function headerTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value))
    return value.filter((item): item is string => typeof item === 'string');
  return [];
}

function pushValue(
  values: string[],
  value: string,
  minimum = MIN_PROTECTED_LENGTH,
) {
  if (value.length < minimum || value.length > MAX_PROTECTED_LENGTH) return;
  if (!values.includes(value)) values.push(value);
}

/**
 * Protect one credential value, such as a secret file's contents. The value and its string
 * leaves enter the bounded durable registry, so every later serializer redacts them even when
 * the scope holds no request.
 */
export function protectSecretValue(value: unknown): void {
  const texts: string[] =
    typeof value === 'string'
      ? [value]
      : Buffer.isBuffer(value)
        ? [value.toString('utf8')]
        : (() => {
            const leaves: string[] = [];
            collectStrings(value, leaves, freshState());
            return leaves;
          })();
  for (const text of texts) {
    remember(secretValues, text, MAX_SECRET_VALUES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const leaves: string[] = [];
      collectStrings(parsed, leaves, freshState());
      for (const leaf of leaves)
        remember(secretValues, leaf, MAX_SECRET_VALUES);
      continue;
    }
    // A credential file that does not parse as JSON is tokenized, not held whole.
    for (const token of text.split(/[^A-Za-z0-9._~+/=:@-]+/))
      remember(secretValues, token, MAX_SECRET_VALUES, 16);
  }
}

/**
 * The request values that must never reach a log line: the body leaves, each header value, each
 * cookie part, each query and path value, and each query-string part.
 */
export function requestLogValues(request: LogRequest): string[] {
  const values: string[] = [];
  for (const source of [
    request.body,
    request.cookies,
    request.params,
    request.query,
  ])
    collectStrings(source, values, freshState());
  for (const [name, raw] of Object.entries(request.headers ?? {})) {
    for (const text of headerTexts(raw)) {
      pushValue(values, text);
      const lower = name.toLowerCase();
      if (lower === 'authorization' || lower === 'cookie')
        for (const part of text.split(/[\s;=]+/)) pushValue(values, part, 8);
    }
  }
  const url = request.url ?? '';
  const queryStart = url.indexOf('?');
  if (queryStart >= 0)
    for (const pair of url.slice(queryStart + 1).split('&'))
      for (const part of pair.split('=')) pushValue(values, part, 8);
  return values;
}

/** Hold the request values for the warnings that the request handlers swallow. */
export function rememberRequestValues(request: LogRequest): void {
  for (const value of requestLogValues(request))
    remember(requestValues, value, MAX_REQUEST_VALUES);
}

/** Redact the registered values and the caller's own protected values, and nothing else. */
export function redactKnownValues(
  text: string,
  extra: readonly string[] = [],
): string {
  let result = text;
  for (const value of [...secretValues, ...requestValues, ...extra]) {
    if (value.length < MIN_PROTECTED_LENGTH) continue;
    if (result.includes(value)) result = result.split(value).join(REDACTED);
  }
  return result;
}

/**
 * Redact untrusted text. A known protected value is removed whole. Text that a native parser,
 * a tokenizer, or a database built around a value is removed by shape: a quoted span, a long
 * opaque token, an address, a URL, a query string, or an authorization value.
 */
export function redactLogText(
  text: string,
  extra: readonly string[] = [],
): string {
  const result = redactKnownValues(text, extra)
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
  return result.length > MAX_MESSAGE_LENGTH
    ? `${result.slice(0, MAX_MESSAGE_LENGTH)}…`
    : result;
}

/**
 * The stack frames without the error-message block. The message block repeats text that a
 * parser built around an untrusted value, so only the frames leave the process.
 */
function stackFrames(
  stack: string,
  extra: readonly string[],
): string | undefined {
  const lines = stack.split('\n');
  const firstFrame = lines.findIndex((line) => /^\s+at\s/.test(line));
  if (firstFrame < 0) return undefined;
  return redactKnownValues(lines.slice(firstFrame).join('\n'), extra).slice(
    0,
    MAX_STACK_LENGTH,
  );
}

/**
 * Read the loggable fields of a thrown value. Only these fields leave the process, and their
 * contents pass the redaction boundary: a request value, a header, a cookie, a token, a query
 * string, or a PostgreSQL `detail`, `where`, or `parameters` value never becomes a field.
 */
export function loggedError(
  error: unknown,
  protectedValues: readonly string[] = [],
): LoggedError {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const extra = [...protectedValues];
  for (const field of ['detail', 'where', 'parameters'])
    collectStrings(value[field], extra, freshState());
  const name = redactKnownValues(
    typeof value.name === 'string'
      ? value.name
      : error instanceof Error
        ? error.name
        : 'Error',
    extra,
  );
  const message = redactLogText(
    typeof value.message === 'string'
      ? value.message
      : typeof error === 'string'
        ? error
        : 'Non-error value thrown.',
    extra,
  );
  const code =
    typeof value.code === 'string'
      ? redactKnownValues(value.code, extra)
      : undefined;
  const stack =
    typeof value.stack === 'string'
      ? stackFrames(value.stack, extra)
      : undefined;
  return {
    name: SAFE_NAME.test(name) ? name.slice(0, 64) : 'Error',
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    ...(code !== undefined && SAFE_CODE.test(code)
      ? { code: code.slice(0, 32) }
      : {}),
    ...(stack ? { stack } : {}),
  };
}

/** The JSON line that one swallowed-promise warning writes, without the logger prefix. */
export function swallowedErrorLine(
  error: unknown,
  correlationId?: string,
): string {
  return JSON.stringify({
    ...(correlationId ? { correlationId } : {}),
    ...loggedError(error),
  });
}

/** One warning for a rejected promise whose caller does not report the failure. */
export function logSwallowedError(
  context: string,
  error: unknown,
  correlationId?: string,
): void {
  new Logger(context).warn(swallowedErrorLine(error, correlationId));
}

/** The line that a failed API startup writes. The operator phrase stays first. */
export function startupFailure(error: unknown): string {
  return `API startup failed ${JSON.stringify(loggedError(error))}`;
}
