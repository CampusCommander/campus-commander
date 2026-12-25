/**
 * A gate between Campus Commander and Google. It lets reads pass and refuses all else.
 * Run: node google-read-gate.mjs <folder with tls.key and tls.crt>
 *
 * The credential of a live run can write to the whole domain, and real accounts stand there. The
 * app containers know each Google name by the address of this gate alone. The gate reads a request
 * once, in the one spelling that the app uses. It builds the request to Google from what it read,
 * so Google never sees a text that the gate did not understand.
 * The rules are in docs/testing/scale-app-check.md.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The only scopes of a token. No one of them can write, so Google refuses each write. */
const READ_SCOPES = ['customer', 'domain', 'orgunit', 'user', 'userschema'].map(
  (name) => `https://www.googleapis.com/auth/admin.directory.${name}.readonly`,
);
const CLAIMS = ['iss', 'scope', 'aud', 'exp', 'iat', 'sub'];
const TOKEN_FORM =
  /^grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=[\w-]+\.([\w-]+)\.[\w-]+$/;

/** The forms that can pass, apart from a GET to the Directory API: method, host, and target. */
const FORMS = new Map([
  ['POST oauth2.googleapis.com /token', 'token'],
  ['POST oauth2.googleapis.com /tokeninfo', 'tokeninfo'],
  ['POST www.googleapis.com /batch/admin/directory_v1', 'batch'],
]);
const DIRECTORY_HOST = 'admin.googleapis.com';
const FORM_TYPE = 'application/x-www-form-urlencoded';
/** A header that names another method, and a body that another reader can cut or decode. */
const BARRED_HEADER = /method|override|^transfer-encoding$|^content-encoding$/;
const BODY_LIMIT = 8 * 1024 * 1024;

/** True when each scope of the signed claims is a read scope. */
function isReadToken(body) {
  const [, claims] = TOKEN_FORM.exec(body) ?? [];
  if (claims === undefined) return false;
  try {
    const held = JSON.parse(Buffer.from(claims, 'base64url').toString());
    // Two equal names, or another spelling, do not give the same text again.
    const again = Buffer.from(JSON.stringify(held)).toString('base64url');
    return (
      again === claims &&
      Object.keys(held).every((name) => CLAIMS.includes(name)) &&
      held.scope.split(' ').every((scope) => READ_SCOPES.includes(scope))
    );
  } catch {
    return false;
  }
}

/** True for a path and a query in their one spelling, with plain query names. */
function isPlainTarget(target) {
  const [path, query, ...rest] = target.split('?');
  if (!/^(?:\/(?:[\w.~!*'()-]|%[0-9A-F]{2})+)+$/.test(path) || rest.length > 0)
    return false;
  if (query === undefined) return true;
  const values = new URLSearchParams(query);
  // A name such as `$httpMethod` turns a read into a write.
  const isPlainName = (name) => /^[A-Za-z]+$/.test(name);
  return values.toString() === query && [...values.keys()].every(isPlainName);
}

const PART =
  /^Content-Type: application\/http\r\nContent-ID: <([\w-]+)>\r\n\r\nGET (\S+)\r\n\r\n$/;

/** The same batch in a new body, or null when the gate cannot read all of it as reads. */
function readBatch(type, body) {
  const [, boundary] = /^multipart\/mixed; boundary=([\w-]+)$/.exec(type) ?? [];
  const end = `--${boundary}--\r\n`;
  if (boundary === undefined || !body.endsWith(end)) return null;
  const [before, ...texts] = body
    .slice(0, -end.length)
    .split(`--${boundary}\r\n`);
  const parts = texts.map((text) => PART.exec(text));
  const isRead = (part) => part !== null && isPlainTarget(part[2]);
  if (before !== '' || parts.length === 0 || !parts.every(isRead)) return null;
  const own = `gate_${randomUUID()}`;
  const lines = parts.map(
    ([, id, target]) =>
      `--${own}\r\nContent-Type: application/http\r\nContent-ID: <${id}>\r\n\r\nGET ${target}\r\n\r\n`,
  );
  return {
    parts: parts.length,
    type: `multipart/mixed; boundary=${own}`,
    body: `${lines.join('')}--${own}--\r\n`,
  };
}

/** What a request asks for. The counts hold this word and nothing else of the request. */
function kindOf(method, host, target) {
  // A target holds no space, so no host can take a part of the path.
  if (method !== 'GET' || host !== DIRECTORY_HOST)
    return FORMS.get(`${method} ${host} ${target}`) ?? 'other';
  const [path] = target.split('?');
  const name = /\/(customers|domains|orgunits|schemas|users)\b/.exec(path)?.[1];
  return `read ${name ?? 'other'}`;
}

/** Decide on one request. The answer holds the request to Google, or the status of the refusal. */
export function admit({ method, target, headers, body }) {
  const { host, authorization } = headers;
  const kind = kindOf(method, host, target);
  let read = null;
  if (!Object.keys(headers).some((name) => BARRED_HEADER.test(name))) {
    if (kind === 'token' && isReadToken(body)) read = { type: FORM_TYPE, body };
    else if (kind === 'tokeninfo' && body === '')
      read = { type: FORM_TYPE, body };
    else if (kind === 'batch') read = readBatch(headers['content-type'], body);
    else if (kind.startsWith('read ') && body === '' && isPlainTarget(target))
      read = { body };
  }
  if (read === null) return { kind, status: kind === 'token' ? 401 : 403 };
  return {
    kind,
    parts: read.parts,
    request: {
      method,
      host,
      path: target,
      body: read.body,
      headers: {
        host,
        accept: 'application/json',
        ...(authorization && kind !== 'token' ? { authorization } : {}),
        ...(read.type ? { 'content-type': read.type } : {}),
        ...(method === 'POST'
          ? { 'content-length': Buffer.byteLength(read.body) }
          : {}),
      },
    },
  };
}

/** The whole text of a stream, with one character for each byte. */
async function textOf(stream, limit = Infinity) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('body-limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('latin1');
}

const isQuota = (status, text) =>
  status === '429' ||
  (status === '403' &&
    /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(text));

/**
 * Build the gate. `connect` changes where the unit test finds Google. The gate container gives no
 * such option, so Node finds Google by its name and checks its certificate.
 */
export function createGate({ key, cert, connect = {} }) {
  const counts = {};
  const tallyOf = (kind) =>
    (counts[kind] ??= {
      sent: 0,
      refused: 0,
      statuses: {},
      quotaAnswers: 0,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: 0,
    });

  /** Send one request. The app that leaves early also ends the request to Google. */
  const ask = (request, outgoing) =>
    new Promise((resolve, reject) => {
      const sent = https.request({ ...request, ...connect }, (answer) =>
        textOf(answer).then(
          (text) =>
            resolve({
              status: answer.statusCode,
              headers: answer.headers,
              text,
            }),
          reject,
        ),
      );
      sent.on('error', reject);
      outgoing.on('close', () => sent.destroy());
      sent.end(request.body);
    });

  /** Count each answer. A batch answer holds one status for each part. */
  const countAnswers = (tally, kind, { status, text }) => {
    const parts = kind === 'batch' ? text.split(/^HTTP\/1\.\d /m).slice(1) : [];
    for (const part of parts.length > 0 ? parts : [`${status} ${text}`]) {
      const code = part.slice(0, 3);
      tally.statuses[code] = (tally.statuses[code] ?? 0) + 1;
      if (isQuota(code, part)) tally.quotaAnswers += 1;
    }
  };

  const server = https.createServer(
    { key, cert },
    async (incoming, outgoing) => {
      const startedAt = performance.now();
      const { method, url: target, headers } = incoming;
      let decision = { kind: 'other', status: 403 };
      try {
        const body = await textOf(incoming, BODY_LIMIT);
        decision = admit({ method, target, headers, body });
      } catch {
        // The body broke off or is too long, so the decision above stands.
      }
      const { kind, request, status, parts } = decision;
      const tally = tallyOf(kind);
      if (!request) {
        tally.refused += 1;
        const error =
          status === 401 ? 'unauthorized_client' : 'refused_by_read_gate';
        outgoing.writeHead(status, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error }));
        return;
      }
      tally.sent += 1;
      if (parts) tally.parts = (tally.parts ?? 0) + parts;
      tally.requestBytes += Buffer.byteLength(request.body);
      try {
        const answer = await ask(request, outgoing);
        countAnswers(tally, kind, answer);
        tally.responseBytes += answer.text.length;
        const kept = ['content-type', 'retry-after'].filter(
          (name) => answer.headers[name] !== undefined,
        );
        outgoing.writeHead(answer.status, {
          ...Object.fromEntries(
            kept.map((name) => [name, answer.headers[name]]),
          ),
          'content-length': answer.text.length,
        });
        outgoing.end(answer.text, 'latin1');
      } catch {
        // The app gets no answer, as after a lost connection. The error can hold an address.
        tally.statuses.none = (tally.statuses.none ?? 0) + 1;
        outgoing.destroy();
      }
      tally.durationMs += Math.round(performance.now() - startedAt);
    },
  );
  return { server, counts };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // Node prints an uncaught error with its data. This process ends with one plain line.
  process.on('uncaughtException', () => {
    console.error('The read gate failed.');
    process.exit(1);
  });
  const fileOf = (name) => readFileSync(join(process.argv[2], name));
  const { server, counts } = createGate({
    key: fileOf('tls.key'),
    cert: fileOf('tls.crt'),
  });
  server.listen(443);
  http
    .createServer((_request, response) => response.end(JSON.stringify(counts)))
    .listen(8080);
}
