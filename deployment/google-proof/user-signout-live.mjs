/**
 * Live check of the sign-out, the administrator role read, and the forced password change.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-signout-live.mjs <key-file> <subject> <client-id> <test-user>
 *
 * The functions of the app send the health checks and the role reads. The account step of the worker
 * sends the sign-outs and each change that the app knows. The stops, the sanitizer, and the restore
 * are those of user-account-live.mjs. A killed process restores nothing, so start the script without
 * a time limit.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { OAuth2Client } from 'google-auth-library';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import {
  GoogleCustomerVerifier,
  GoogleUserReader,
  GoogleUserWriter,
} from '@campus/google-connection';
import {
  decodeBody,
  googleReason,
  parseMultipartResponse,
} from '../../libs/google-connection/src/lib/batch.ts';
import { userAccountJobTypes } from '../../worker/src/user-account-job-types.ts';
import {
  DIRECTORY,
  SCOPES,
  STEP_LIMIT_MS,
  STOP_STATUSES,
  accountRefusal,
  allowsRequest,
  halt,
  readRequest,
  requireRequest,
  runCheck,
  runScript,
  within,
} from './user-account-live.mjs';
import {
  accountComparison,
  failureCode,
  isOk,
  seconds,
  userUrl,
} from './user-clear-live.mjs';

export const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-signout-live.mjs <key-file> <subject> <client-id> <test-user>';

const BATCH_URL = 'https://www.googleapis.com/batch/admin/directory_v1';
/** The limit of one call of the app. The own limit of the worker is 60 seconds. */
const CALL_LIMIT_MS = 70_000;
/** The two capabilities of S4-G1. */
const CAPABILITIES = ['user-sign-out', 'user-role-read'];
const FIELDS_AFTER_MS = 60_000;
/** An old copy can show a state too early, so each state must show for this long. */
const HOLD_MS = 10_000;
/**
 * A made-up ID in the form of Google. Its sign-out opens only after a read of this run answered
 * 404, so no person loses a session.
 */
export const UNKNOWN_USER = '100000000000000000001';

const limitations = [
  'The answers settle one test user of one domain on the day of the run.',
  'No read of the API shows a session. The run proves the answer of Google to a sign-out, and it does not prove that a browser session ended.',
  'The worker result comes from the account step of the worker with the real answer of Google. A ready connection and a user without protection stand in for its database. No job ran.',
  'The writer of the app sets a forced password change and never ends one. The script sends that change itself.',
  'Each time starts at the answer of a write and ends at the first read of a state that then shows for 10 seconds. The check waits one second between two reads.',
  'changedFields compares two reads of the account. A field can also change without the sign-out. changedFieldsBefore compares two reads before the first sign-out.',
  'The unknown ID is one made-up ID in the form of Google. An ID of another domain can get another answer.',
  'The only request about the delegated subject is the read of its roles.',
];

/**
 * A batch body with one part, as the app writes it. The app numbers the parts of a call, so the
 * repeat of a part has a higher number and never passes.
 */
const ONE_PART =
  /^--(batch_[0-9a-f-]{36})\r\nContent-Type: application\/http\r\nContent-ID: <cc-1>\r\n\r\n([A-Z]+) (\/[!-~]+)\r\n(?:Content-Type: application\/json; charset=UTF-8\r\n\r\n([^\r\n]+))?\r\n--\1--\r\n$/;

/** The user IDs of the role assignments that Google returned. A group role names a group. */
function roleAssigneeIds(answers) {
  const ids = new Set();
  for (const answer of answers) {
    const items = answer?.body?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items)
      if (
        typeof item?.assignedTo === 'string' &&
        item.assignedTo.length > 0 &&
        item.assignedTo === item.assignedTo.trim() &&
        typeof item.assigneeType === 'string' &&
        item.assigneeType.toLowerCase() === 'user'
      )
        ids.add(item.assignedTo);
  }
  return [...ids];
}

/**
 * The request of options that were read once. A batch gives the request of its one part, and only
 * when its options are exactly the options that `batch.ts` sends. gaxios also reads a header, `data`
 * in place of the body, a serializer, an adapter, and an agent, so one more option can carry another
 * request. A direct request holds the four options that the guard compares, and two that change
 * nothing in it: the time limit and `retry: false` of `perform`.
 */
function requestOf(options) {
  if (options.url !== BATCH_URL) {
    const { method, url, data, params, ...others } = options;
    const { timeout = 0, retry = false, ...unread } = others;
    const isKnown =
      typeof timeout === 'number' &&
      retry === false &&
      Object.keys(unread).length === 0;
    return isKnown ? { method, url, data, params } : {};
  }
  const part = ONE_PART.exec(options.body);
  const form = {
    url: BATCH_URL,
    method: 'POST',
    headers: { 'content-type': `multipart/mixed; boundary=${part?.[1]}` },
    body: part?.[0],
    responseType: 'text',
  };
  if (part === null || !isDeepStrictEqual(options, form)) return {};
  const [, , method, path, json] = part;
  const data = json && JSON.parse(json);
  // The parser keeps the last of two equal names, so the text must be the one that the app writes.
  if (json && JSON.stringify(data) !== json) return {};
  return { method, url: `${new URL(DIRECTORY).origin}${path}`, data };
}

/** The request that a Google client sends. Options that no guard can read in full give an empty one. */
export function sentRequest(options) {
  try {
    return requestOf(readRequest(options));
  } catch {
    return {};
  }
}

/**
 * Whether a request passes: as one of three reads of the first check, which are the test user, the
 * category, and the units, or as one of the requests that `openedBy` and the restore name in full. A
 * request passes only when it equals one of them. So another user, a neighbor of a path, another
 * field, and a query have no way through. The account of the first read decides who the test user
 * is.
 */
export function allowsOpened(request, target, openedBy) {
  const { method, url, data, params } = request;
  const { baseUrl, testUser, state } = target;
  const isRead = method === 'GET' && url !== `${baseUrl}/users`;
  if (isRead && allowsRequest(request, target)) return true;
  const { first } = state;
  if (accountRefusal({ httpStatus: 200, body: first }, target) !== null)
    return false;
  const byAddress = userUrl(baseUrl, testUser);
  const opened = [
    // The script sends these three itself, also in the restore.
    ['PATCH', byAddress, { suspended: false }],
    ['PATCH', byAddress, { orgUnitPath: first.orgUnitPath }],
    ['PATCH', byAddress, { changePasswordAtNextLogin: false }],
    ...openedBy(target),
  ];
  return opened.some(([verb, place, body, search]) =>
    isDeepStrictEqual([method, url, data, params], [verb, place, body, search]),
  );
}

/** The requests of this check. The delegated subject has one, the read of its roles. */
export function allowsSignOutRequest(request, target) {
  // A later page of a role read differs in its token only.
  const { pageToken } = request.params ?? {};
  const page = pageToken === undefined ? {} : { pageToken };
  return allowsOpened(request, target, ({ baseUrl, subject, state }) => {
    const { first, unknownIsFree } = state;
    const byId = userUrl(baseUrl, first.id);
    const unknown = userUrl(baseUrl, UNKNOWN_USER);
    const roles = `${baseUrl}/customer/${first.customerId}/roleassignments`;
    const rolesOf = (userKey) => ({
      userKey,
      includeIndirectRoleAssignments: true,
      ...page,
    });
    return [
      ['POST', `${byId}/signOut`],
      ...(unknownIsFree === true ? [['POST', `${unknown}/signOut`]] : []),
      ['PATCH', byId, { suspended: true }],
      ['PATCH', byId, { suspended: false }],
      ['PATCH', byId, { changePasswordAtNextLogin: true }],
      ['GET', unknown, undefined, { fields: 'id' }],
      ['GET', roles, undefined, { maxResults: 1, ...page }],
      ['GET', roles, undefined, rolesOf(first.id)],
      ['GET', roles, undefined, rolesOf(subject)],
      ['GET', roles, undefined, rolesOf(UNKNOWN_USER)],
    ];
  });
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
 * Put the guard before each request of each Google client, until the process ends. The functions of
 * the app create their own clients, so no other place sees their requests. The returned function
 * runs one function of the app and answers its value or its error, with each answer of Google. The
 * first 403, 412, or 429 ends the function, because the app repeats a request after a limit. An
 * ended function sends nothing more.
 */
export function openApp(target, stopIfAsked, limitMs = CALL_LIMIT_MS) {
  const { request } = OAuth2Client.prototype;
  /** The call of the app that a request belongs to. A request of the script belongs to none. */
  const calls = new AsyncLocalStorage();
  OAuth2Client.prototype.request = async function (options) {
    const call = calls.getStore();
    let sent;
    try {
      if (call?.controller.signal.aborted) throw halt('call-ended');
      // The restore runs after a stop signal, so the signal ends a call of the app only.
      if (call) stopIfAsked();
      const read = readRequest(options);
      requireRequest(sentRequest(read), target);
      // The client writes its headers into the options, so it gets an open object of its own. Each
      // value in it is the frozen one that the guard read.
      sent = { ...read };
    } catch (error) {
      if (call) call.refusal ??= error;
      throw error;
    }
    if (!call) return await request.call(this, sent);
    let answer = { httpStatus: null, errorReason: null };
    try {
      const response = await request.call(this, sent);
      answer = answerOf(sent, response);
      return response;
    } catch (error) {
      answer.errorReason = failureCode(error);
      if (error.response) answer = answerOf(sent, error.response);
      throw error;
    } finally {
      call.answers.push(answer);
      if (STOP_STATUSES.includes(answer.httpStatus)) call.controller.abort();
    }
  };
  return async (work) => {
    stopIfAsked();
    const controller = new AbortController();
    const call = { answers: [], refusal: null, controller };
    const result = { answers: call.answers };
    try {
      const running = calls.run(call, () => work(controller.signal));
      result.value = await within(running, limitMs);
    } catch (error) {
      result.error = error;
    } finally {
      controller.abort();
    }
    if (call.refusal !== null) throw call.refusal;
    return result;
  };
}

/**
 * Send one action through the account step of the worker, with the writer of the app. The answer is
 * the entry that a job records. No database stands behind the step: the connection is ready, and
 * the user is not protected.
 */
async function sendAction(credential, customerId, user, action, signal) {
  const connection = {
    outcome: 'ready',
    credentialId: 'live-check',
    generation: 1,
    envelope: credential,
  };
  const [{ handlers }] = userAccountJobTypes({
    writer: new GoogleUserWriter(),
    credential: { open: (envelope) => envelope },
    database: {
      query: async (statement, [, , users]) => ({
        rows:
          users === undefined
            ? [{ result: connection }]
            : [{ userId: user.id, connectionAccount: false }],
      }),
    },
  });
  const values = { suspend: [false, true], reactivate: [true, false] };
  const [before, after] = values[action] ?? [null, null];
  const { primaryEmail } = user;
  const { success, failure } = await handlers.updateApiData.sendRound(
    [{ [user.id]: { primaryEmail, action, before, after } }],
    {
      customerId,
      executionId: 'live-check',
      options: { source: 'one-user', action, roundSize: 1 },
      signal,
    },
  );
  return [...success, ...failure][0][user.id];
}

/** The names that a comparison of two accounts found different. */
export const differing = (comparison) =>
  Object.keys(comparison).filter((name) => comparison[name] === 'no');

/** The parts of a step that each check with the functions of the app shares. */
export function appSteps(tools) {
  const { ask, evidence, requireAllowed, target } = tools;

  /** Record the last answer of a step. A stop status and a lost answer end the steps. */
  const record = (step, { answers, error }, facts = {}) => {
    const { httpStatus, errorReason, partHeaders, body } = answers.at(-1) ?? {};
    const entry = {
      step,
      requests: answers.length,
      httpStatus: httpStatus ?? null,
      errorReason: errorReason ?? null,
      ...(partHeaders && { partHeaders, hasBody: body !== null }),
      ...(error && { failure: failureCode(error) }),
      ...facts,
    };
    evidence.steps.push(entry);
    requireAllowed(step, 'request', entry);
    if (entry.httpStatus === null) throw halt(`${step}-without-answer`);
    return entry;
  };
  const readAccount = async (step) => {
    const result = await ask('user', tools.readAccount);
    requireAllowed(step, 'read', result);
    if (!isOk(result)) throw halt(`${step}-without-read`);
    return result.body;
  };
  /** Read until the change of a step shows. The next step builds on it. */
  const show = async (entry, data) => {
    if (!isOk(entry)) throw halt(`${entry.step}-refused`);
    const fields = `id,${Object.keys(data)}`;
    const limits = { limitMs: STEP_LIMIT_MS, holdMs: HOLD_MS };
    const seen = await tools.watchUser(
      entry.step,
      fields,
      tools.shows(data),
      limits,
    );
    entry.shownAfterSeconds = seconds(seen.shownAt);
    if (!seen.done) throw halt(`${entry.step}-not-shown`);
  };
  /** Read the account a minute after a step, and name each field that changed since `before`. */
  const fieldsAfter = async (name, before) => {
    const answeredAt = tools.clock();
    await tools.pause(FIELDS_AFTER_MS);
    const after = await readAccount(`read-after-${name}`);
    const entry = {
      step: `fields-after-${name}`,
      readAfterSeconds: seconds(tools.clock() - answeredAt),
      changedFields: differing(accountComparison(before, after)),
      changedFieldsBefore: differing(
        accountComparison(tools.state.first, before),
      ),
    };
    evidence.steps.push(entry);
    return entry;
  };
  const callApp = openApp(target, tools.stopIfAsked);
  return { callApp, fieldsAfter, readAccount, record, show };
}

/** Run the steps in order. A thrown code ends them, and `runCheck` then restores the user. */
async function runSignOutSteps(tools) {
  const { ask, credential, state, target } = tools;
  const { callApp, fieldsAfter, readAccount, record, show } = appSteps(tools);

  /** Send one action of the app. A flag turns true before the request leaves. */
  const act = async (step, action, user = state.first) => {
    state.userWritten = true;
    state.passwordChangeWritten ||= action === 'require-password-change';
    const { customerId } = state.first;
    const result = await callApp((signal) =>
      sendAction(credential, customerId, user, action, signal),
    );
    const { outcome, error = null, googleStatus = null } = result.value ?? {};
    return record(step, result, { worker: { outcome, error, googleStatus } });
  };
  const readRole = async (step, userKey) => {
    const { customerId } = state.first;
    const result = await callApp((signal) =>
      new GoogleUserReader().holdsAdminRole(
        credential,
        customerId,
        userKey,
        signal,
      ),
    );
    const answerKeys = Object.keys(result.answers.at(-1)?.body ?? {}).sort();
    const entry = record(step, result, {
      holdsRole: result.value ?? null,
      answerKeys,
    });
    return { ...entry, answers: result.answers };
  };

  await tools.openUnits();
  await tools.openAccount();
  const { first } = state;
  if (typeof first.changePasswordAtNextLogin !== 'boolean')
    throw halt('account-read-incomplete');

  const health = await callApp((signal) =>
    new GoogleCustomerVerifier().checkCapabilities(
      credential,
      first.customerId,
      CAPABILITIES,
      signal,
    ),
  );
  record('health-checks', health, { results: health.value?.results ?? null });
  const own = await readRole('role-read-test-user', first.id);
  if (own.holdsRole !== false) throw halt('test-user-role-not-excluded');
  const subjectRole = await readRole('role-read-subject', target.subject);
  if (typeof subjectRole.holdsRole !== 'boolean')
    throw halt('subject-id-unknown');
  // Only the answer that ended the validated read names the subject. A rejected earlier attempt
  // carries an error body, and its items never count.
  const subjectIds = roleAssigneeIds([subjectRole.answers.at(-1)]);
  if (subjectIds.length !== 1) throw halt('subject-id-unknown');
  if (first.id.toLowerCase() === subjectIds[0].toLowerCase())
    throw halt('user-is-delegated-subject');

  const before = await readAccount('read-before-sign-out');
  await act('sign-out-active', 'sign-out');
  await act('sign-out-again', 'sign-out');
  await fieldsAfter('sign-out', before);

  const step = 'require-password-change';
  const endPasswordChange = async (name) => {
    state.passwordChangeWritten = true;
    const ended = { changePasswordAtNextLogin: false };
    const answer = await tools.write('PATCH', ended);
    await show(record(name, { answers: [answer] }), ended);
  };
  // The test user can start with a forced password change. The run ends without one in each case.
  if (first.changePasswordAtNextLogin)
    await endPasswordChange('end-first-password-change');
  await show(await act(step, step), { changePasswordAtNextLogin: true });
  await endPasswordChange('end-password-change');

  // Google can answer 403 to a suspended user and to an unknown ID, and a 403 ends the run. So
  // these two come last.
  await show(await act('suspend', 'suspend'), { suspended: true });
  await act('sign-out-suspended', 'sign-out');
  await show(await act('reactivate', 'reactivate'), { suspended: false });

  const found = await ask('user', {
    method: 'GET',
    url: userUrl(target.baseUrl, UNKNOWN_USER),
    params: { fields: 'id' },
  });
  const unknown = record('read-unknown-id', { answers: [found] });
  if (unknown.httpStatus !== 404) throw halt('unknown-id-exists');
  state.unknownIsFree = true;
  await act('sign-out-unknown-id', 'sign-out', {
    id: UNKNOWN_USER,
    primaryEmail: 'unknown-user@example.org',
  });
  await readRole('role-read-unknown-id', UNKNOWN_USER);
}

export const signOutCheck = {
  name: 'user-signout',
  usage,
  scopes: {
    units: SCOPES.units,
    schemas: SCOPES.schemas,
    user: SCOPES.user,
  },
  allows: allowsSignOutRequest,
  limitations,
  sections: () => ({
    scopes: [
      SCOPES.units,
      SCOPES.schemas,
      SCOPES.user,
      ...GOOGLE_CAPABILITIES.filter(({ id }) => CAPABILITIES.includes(id)).map(
        ({ scope }) => scope,
      ),
    ],
    orgUnits: null,
    steps: [],
  }),
  steps: runSignOutSteps,
  summarize: () => ({}),
};

/** Run the steps, restore the user, and write the sanitized evidence. */
export const runSignOut = (credential, options) =>
  runCheck(credential, options, signOutCheck);

await runScript(import.meta.url, signOutCheck);
