/**
 * The worker equivalent of `api/src/app/error-log.ts`. The worker does not depend on Nest, so
 * this module writes the same JSON line through `console.warn`. Error text is untrusted: a
 * parser, a tokenizer, or a database can build the message and stack around a value that must
 * not leave the process. Registered credential values are removed whole, and quoted spans,
 * long opaque tokens, addresses, URLs, query strings, and authorization values are removed by
 * shape.
 */

const REDACTED = '[redacted]';
const MIN_PROTECTED_LENGTH = 4;
const MAX_PROTECTED_LENGTH = 512;
const MAX_SECRET_VALUES = 64;
const MAX_MESSAGE_LENGTH = 1024;
const MAX_STACK_LENGTH = 4096;
const MAX_VALUE_NODES = 200;
const MAX_VALUE_DEPTH = 5;
const MAX_VALUE_KEYS = 50;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SAFE_CODE = /^[A-Za-z0-9_]+$/;

const secretValues: string[] = [];

function remember(value: string, minimum = MIN_PROTECTED_LENGTH): void {
  if (value.length < minimum || value.length > MAX_PROTECTED_LENGTH) return;
  const index = secretValues.indexOf(value);
  if (index >= 0) secretValues.splice(index, 1);
  secretValues.push(value);
  while (secretValues.length > MAX_SECRET_VALUES) secretValues.shift();
}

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

/** Protect one credential value so every later warning redacts it. */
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
    remember(text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const leaves: string[] = [];
      collectStrings(parsed, leaves, freshState());
      for (const leaf of leaves) remember(leaf);
      continue;
    }
    for (const token of text.split(/[^A-Za-z0-9._~+/=:@-]+/))
      remember(token, 16);
  }
}

/** Redact the registered credential values and the caller's own protected values. */
export function redactKnownValues(
  text: string,
  extra: readonly string[] = [],
): string {
  let result = text;
  for (const value of [...secretValues, ...extra]) {
    if (value.length < MIN_PROTECTED_LENGTH) continue;
    if (result.includes(value)) result = result.split(value).join(REDACTED);
  }
  return result;
}

/** Redact untrusted text by known value and by shape. */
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

/** The frames without the error-message block, which repeats untrusted text. */
function stackFrames(
  stack: string,
  extra: readonly string[] = [],
): string | undefined {
  const lines = stack.split('\n');
  const firstFrame = lines.findIndex((line) => /^\s+at\s/.test(line));
  if (firstFrame < 0) return undefined;
  return redactKnownValues(lines.slice(firstFrame).join('\n'), extra).slice(
    0,
    MAX_STACK_LENGTH,
  );
}

/** The JSON line that one swallowed-promise warning writes. */
export function swallowedErrorLine(
  context: string,
  error: unknown,
  correlationId?: string,
): string {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const extra: string[] = [];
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
  return JSON.stringify({
    context,
    ...(correlationId ? { correlationId } : {}),
    name: SAFE_NAME.test(name) ? name.slice(0, 64) : 'Error',
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    ...(code !== undefined && SAFE_CODE.test(code)
      ? { code: code.slice(0, 32) }
      : {}),
    ...(stack ? { stack } : {}),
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
