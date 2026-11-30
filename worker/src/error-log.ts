/**
 * The worker equivalent of `api/src/app/error-log.ts`. The worker does not depend on Nest, so
 * this module writes the same JSON line through `console.warn`. Error text is untrusted: a
 * parser, a tokenizer, or a database can build the message and stack around a value that must
 * not leave the process. Every value enters the list whole, so a short value and a value longer
 * than a token both match. A list that a limit could not complete fails closed: the field
 * becomes empty instead of emitting text that may hold a protected value.
 */

const REDACTED = '[redacted]';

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
 * incomplete.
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

/** Hold every leaf value of one credential. A limit marks the list incomplete. */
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

/**
 * Hold one credential value. The raw bytes are held whole, and each value that a JSON document
 * decodes to is held too, so an error that reflects a parsed leaf is redacted.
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

interface Prepared {
  values: string[];
  numbers: string[];
  complete: boolean;
}

function prepare(
  values: Iterable<string>,
  numbers: Iterable<string>,
  complete: boolean,
): Prepared {
  const unique = [...new Set(values)];
  unique.sort((left, right) => right.length - left.length);
  const uniqueNumbers = [...new Set(numbers)];
  uniqueNumbers.sort((left, right) => right.length - left.length);
  return { values: unique, numbers: uniqueNumbers, complete };
}

function secretProtection(): Prepared {
  return prepare(secretValues, secretNumbers, secretsComplete);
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
 * a message may hold a line that looks like a frame, so the block is never trusted.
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
function errorFields(value: Record<string, unknown>): Prepared {
  const state = collector();
  for (const field of ['detail', 'where', 'parameters'])
    collectValue(state, value[field], 0);
  return prepare(state.values, state.numbers, state.complete);
}

/** The loggable fields of one thrown value: name, message, PostgreSQL code, and stack. */
function loggedError(
  error: unknown,
  prepared: Prepared,
): Record<string, unknown> {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const own = errorFields(value);
  const all = prepare(
    [...prepared.values, ...own.values],
    [...prepared.numbers, ...own.numbers],
    prepared.complete && own.complete,
  );
  const name = sealName(
    typeof value.name === 'string'
      ? value.name
      : error instanceof Error
        ? error.name
        : 'Error',
    all,
  );
  const message = sealMessage(
    typeof value.message === 'string'
      ? value.message
      : typeof error === 'string'
        ? error
        : 'Non-error value thrown.',
    all,
  );
  const code =
    typeof value.code === 'string' ? sealCode(value.code, all) : undefined;
  const stack =
    typeof value.stack === 'string' ? sealStack(value.stack, all) : undefined;
  return {
    name,
    message,
    ...(code !== undefined ? { code } : {}),
    ...(stack ? { stack } : {}),
  };
}

/** The JSON line that one swallowed-promise warning writes. */
export function swallowedErrorLine(
  context: string,
  error: unknown,
  correlationId?: string,
): string {
  return JSON.stringify({
    context,
    ...(correlationId ? { correlationId } : {}),
    ...loggedError(error, secretProtection()),
  });
}

/**
 * One warning for a rejected promise that the caller does not report. The line holds the error
 * name, message, PostgreSQL code, and stack only. A PostgreSQL `detail`, `where`, or
 * `parameters` field never becomes a field, because it carries tenant values.
 */
export function warnSwallowedError(
  context: string,
  error: unknown,
  correlationId?: string,
): void {
  console.warn(swallowedErrorLine(context, error, correlationId));
}
