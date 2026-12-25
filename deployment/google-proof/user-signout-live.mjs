/**
 * Live check of the sign-out, the administrator role read, and the forced password change.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-signout-live.mjs <key-file> <subject> <client-id> <test-user>
 *
 * The functions of the app send the health checks, the role reads, the sign-outs, and each account
 * change that they know. The stops, the sanitizer, and the restore are those of
 * user-account-live.mjs. A killed process restores nothing, so start the script without a time limit.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { OAuth2Client } from 'google-auth-library';
import {
  decodeBody,
  googleReason,
  parseMultipartResponse,
} from '../../libs/google-connection/src/lib/batch.ts';
import {
  DIRECTORY,
  STOP_STATUSES,
  accountRefusal,
  allowsRequest,
  halt,
  requireRequest,
  within,
} from './user-account-live.mjs';
import { failureCode, userUrl } from './user-clear-live.mjs';

const BATCH_URL = 'https://www.googleapis.com/batch/admin/directory_v1';
/** The limit of one call of the app, as in the worker. */
const CALL_LIMIT_MS = 60_000;
/**
 * A made-up ID in the form of Google. Its sign-out opens only after a read of this run answered
 * 404, so no person loses a session.
 */
export const UNKNOWN_USER = '100000000000000000001';

/**
 * A batch body with one part, as the app writes it. The app numbers the parts of a call, so the
 * repeat of a part has a higher number and never passes.
 */
const ONE_PART =
  /^--(batch_[0-9a-f-]{36})\r\nContent-Type: application\/http\r\nContent-ID: <cc-1>\r\n\r\n([A-Z]+) (\/[!-~]+)\r\n(?:Content-Type: application\/json; charset=UTF-8\r\n\r\n([^\r\n]+))?\r\n--\1--\r\n$/;

/**
 * The request that a Google client sends. A batch gives the request of its one part. A direct
 * request with a header or a raw body gives none, because the guard does not read them.
 */
export function sentRequest(options) {
  if (options.url !== BATCH_URL)
    return options.headers || options.body ? {} : options;
  const part = ONE_PART.exec(options.body);
  const type = `multipart/mixed; boundary=${part?.[1]}`;
  if (part === null || options.headers?.['content-type'] !== type) return {};
  const [, , method, path, json] = part;
  const url = `${new URL(DIRECTORY).origin}${path}`;
  return { method, url, data: json && JSON.parse(json) };
}

/**
 * The requests of this check. The reads of the first check stay open. Each other request is here
 * in full, and a request passes only when it equals one of them. So another user, a neighbor of
 * `signOut`, another field, and a query have no way through. The account of the first read decides
 * who the test user is. The delegated subject has one request, the read of its roles.
 */
export function allowsSignOutRequest(request, target) {
  const { method, url, data, params } = request;
  const { baseUrl, testUser, subject, state } = target;
  if (method === 'GET' && allowsRequest(request, target)) return true;
  const { first, unknownIsFree } = state;
  if (accountRefusal({ httpStatus: 200, body: first }, target) !== null)
    return false;
  const byId = userUrl(baseUrl, first.id);
  const byAddress = userUrl(baseUrl, testUser);
  const unknown = userUrl(baseUrl, UNKNOWN_USER);
  const roles = `${baseUrl}/customer/${first.customerId}/roleassignments`;
  const rolesOf = (userKey) => ({
    userKey,
    includeIndirectRoleAssignments: true,
  });
  const opened = [
    ['POST', `${byId}/signOut`],
    ...(unknownIsFree === true ? [['POST', `${unknown}/signOut`]] : []),
    ['PATCH', byId, { suspended: true }],
    ['PATCH', byId, { suspended: false }],
    ['PATCH', byId, { changePasswordAtNextLogin: true }],
    // The script sends these three itself, also in the restore.
    ['PATCH', byAddress, { suspended: false }],
    ['PATCH', byAddress, { orgUnitPath: first.orgUnitPath }],
    ['PATCH', byAddress, { changePasswordAtNextLogin: false }],
    ['GET', unknown, undefined, { fields: 'id' }],
    ['GET', roles, undefined, { maxResults: 1 }],
    ['GET', roles, undefined, rolesOf(first.id)],
    ['GET', roles, undefined, rolesOf(subject)],
    ['GET', roles, undefined, rolesOf(UNKNOWN_USER)],
  ];
  // A later page of a role read differs in its token only.
  const { pageToken, ...page } = params ?? {};
  const query = url === roles && pageToken !== undefined ? page : params;
  return opened.some(([verb, place, body, search]) =>
    isDeepStrictEqual([method, url, data, query], [verb, place, body, search]),
  );
}

/** What one answer shows. The body stays in memory, and each header gives its name only. */
function answerOf({ url }, { status, headers, data }) {
  if (url !== BATCH_URL || status >= 300) {
    const body = typeof data === 'string' ? decodeBody(data) : data;
    return { httpStatus: status, errorReason: googleReason(body), body };
  }
  const [part] = parseMultipartResponse(
    headers.get('content-type') ?? '',
    data,
  );
  if (part === undefined)
    return { httpStatus: null, errorReason: 'missing-part' };
  return {
    httpStatus: part.status,
    errorReason: googleReason(part.body),
    body: part.body,
    partHeaders: Object.keys(part.headers).sort(),
  };
}

/**
 * Put the guard before each request of each Google client in this process. The functions of the app
 * create their own clients, so no other place sees their requests. `call` runs one function of the
 * app and answers its value or its error, with each answer of Google. The first 403, 412, or 429
 * ends the function, because the app repeats a request after a limit. An ended function sends
 * nothing more.
 */
export function openApp(target, stopIfAsked, limitMs = CALL_LIMIT_MS) {
  const { request } = OAuth2Client.prototype;
  /** The call that a request belongs to. A request of the script belongs to none. */
  const calls = new AsyncLocalStorage();
  OAuth2Client.prototype.request = async function (options) {
    const {
      answers = [],
      controller = new AbortController(),
      ...current
    } = calls.getStore() ?? {};
    try {
      if (controller.signal.aborted) throw halt('call-ended');
      stopIfAsked();
      requireRequest(sentRequest(options), target);
    } catch (error) {
      current.refuse?.(error);
      throw error;
    }
    let answer = { httpStatus: null, errorReason: null };
    try {
      const response = await request.call(this, options);
      answer = answerOf(options, response);
      return response;
    } catch (error) {
      answer.errorReason = failureCode(error);
      if (error.response) answer = answerOf(options, error.response);
      throw error;
    } finally {
      answers.push(answer);
      if (STOP_STATUSES.includes(answer.httpStatus)) controller.abort();
    }
  };
  return {
    call: async (work) => {
      stopIfAsked();
      const controller = new AbortController();
      const result = { answers: [] };
      let refusal = null;
      const refuse = (error) => (refusal ??= error);
      const current = { answers: result.answers, controller, refuse };
      try {
        const running = calls.run(current, () => work(controller.signal));
        result.value = await within(running, limitMs);
      } catch (error) {
        result.error = error;
      } finally {
        controller.abort();
      }
      if (refusal !== null) throw refusal;
      return result;
    },
    close: () => {
      OAuth2Client.prototype.request = request;
    },
  };
}
