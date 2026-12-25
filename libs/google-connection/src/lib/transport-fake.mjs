import { mock } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import { multipartReply, parseBatchRequest } from './batch-fake.mjs';

/**
 * Test double for Google under `google-auth-library`. It replaces the transport alone, so the token
 * exchange, the request allowlist, the abort signal, and the error handling of each client stay real.
 */

/** The answer of a request that waits until its signal ends. */
export const HANG = Symbol('hang');

/** The kinds of requests, in the words of the reset. A batch holds one part here. */
function readRequest(options, scopes) {
  const headers = new Headers(options.headers);
  const { pathname } = new URL(options.url);
  if (pathname === '/token') {
    const claims = options.data.get('assertion').split('.')[1];
    const { scope } = JSON.parse(Buffer.from(claims, 'base64url'));
    return { kind: 'token', scope };
  }
  if (pathname === '/tokeninfo')
    return {
      kind: 'tokeninfo',
      scope: scopes.get(headers.get('authorization').split(' ')[1]),
    };
  if (pathname.endsWith('/roleassignments'))
    return { kind: 'roles', path: pathname, query: { ...options.params } };
  const [part, ...others] = parseBatchRequest({
    ...options,
    headers: Object.fromEntries(headers),
  });
  if (others.length > 0) throw new Error('A batch holds more than one part.');
  return { kind: part.method, ...part };
}

/** Wait for the end of the signal. */
const ended = (signal) =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });

/**
 * `answer(request)` runs for each request except `tokeninfo`. It returns `{ status, body? }`, null for
 * a lost connection, `HANG`, or a promise of one of them. Without an answer a token is minted.
 * Call `mock.restore()` of the returned method to end the double.
 */
export function fakeGoogleTransport(answer) {
  const scopes = new Map();
  const transport = Object.getPrototypeOf(new OAuth2Client().transporter);
  return mock.method(transport, 'request', async (options) => {
    /** A transport error holds the whole request, as gaxios builds it. */
    const fault = (extra) =>
      Object.assign(
        new Error('The request failed.', { cause: { config: options } }),
        { config: options, ...extra },
      );
    const { signal } = options;
    if (signal.aborted) throw fault({ name: 'AbortError' });
    const request = readRequest(options, scopes);
    let reply;
    if (request.kind === 'tokeninfo')
      reply = { body: { expires_in: 3599, scope: request.scope } };
    else reply = await Promise.race([answer(request), ended(signal)]);
    if (reply === HANG) await ended(signal);
    if (signal.aborted) throw fault({ name: 'AbortError' });
    if (reply === null) throw fault({ code: 'ECONNRESET' });
    if (request.kind === 'token' && reply === undefined) {
      const token = `made-up-${scopes.size + 1}`;
      scopes.set(token, request.scope);
      reply = { body: { access_token: token, expires_in: 3600 } };
    }
    const { status = 200, body, headers = {} } = reply;
    const isPart = request.contentId !== undefined;
    const response = {
      config: options,
      status: isPart ? 200 : status,
      headers: new Headers(
        isPart
          ? { 'content-type': 'multipart/mixed; boundary=batch_reply' }
          : headers,
      ),
      data: isPart
        ? multipartReply([
            { contentId: request.contentId, status, body, headers },
          ])
        : body,
    };
    if (response.status >= 300) throw fault({ response });
    return response;
  });
}
