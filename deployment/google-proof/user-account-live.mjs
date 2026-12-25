/**
 * Live check of the status, organization unit, and mixed writes on one test user.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-account-live.mjs <key-file> <subject> <client-id> <test-user>
 *
 * Part A reads the organization units and the unit path of every user, and records counts.
 * Part B changes the status, the unit, and the values of the category CcLiveAccount on the one
 * test user of its argument. It records the status and the key names of each answer, and the
 * seconds until a read shows the new state.
 * A `finally` block restores the user and removes the category, also after a lost answer, a thrown
 * error, and a stop signal. The evidence under deployment/evidence/ holds no tenant value.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { validateServiceAccount } from '@campus/google-connection';
import {
  CLIENT_ID_PLACEHOLDER,
  CUSTOMER_PLACEHOLDER,
  SCHEMA_SCOPE,
  SUBJECT_PLACEHOLDER,
  TEST_USER_PLACEHOLDER,
  USER_SCOPE,
  accountComparison,
  answerShape,
  failureCode,
  isOk,
  isRefusal,
  perform,
  revision,
  sanitizeEvidence,
  schemasUrl,
  seconds,
  singleScopeClient,
  userUrl,
} from './user-clear-live.mjs';

export const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-account-live.mjs <key-file> <subject> <client-id> <test-user>';

/** The only category this check reads or writes, with its two single text attributes. */
export const CATEGORY = 'CcLiveAccount';
export const ATTRIBUTES = ['One', 'Two'];
/** The only keys of a user body. A password, a recovery field, and every other key stay out. */
const USER_FIELDS = ['suspended', 'orgUnitPath', 'customSchemas'];
/** One single-scope client for each kind of request. The delegation holds the four scopes. */
export const SCOPES = {
  units: 'https://www.googleapis.com/auth/admin.directory.orgunit.readonly',
  users: 'https://www.googleapis.com/auth/admin.directory.user.readonly',
  schemas: SCHEMA_SCOPE,
  user: USER_SCOPE,
};
/** The `type` value and the mask that the built `readOrgUnitTree` sends. The test pins both. */
export const ORG_UNIT_PARAMS = {
  type: 'all_including_parent',
  fields: 'organizationUnits(orgUnitId,name,orgUnitPath,parentOrgUnitId)',
};
/** The unit of steps 7 and 8. The check stops before a write when a unit holds this path. */
export const UNKNOWN_UNIT = '/cc-live-account-unknown-unit';
export const DIRECTORY = 'https://admin.googleapis.com/admin/directory/v1';
/** What the evidence holds in place of a password of the run. */
export const REMOVED = '(removed)';
/** The read-back fields of the S5 design, section 7. */
const READ_BACK_FIELDS =
  'id,suspended,suspensionReason,orgUnitPath,customSchemas';
/** Google can change these account fields without a write of this check. */
const CAN_DIFFER = ['suspensionReason', 'lastLoginTime', 'etag'];
/** The slowest of 340 status changes needed 61.2 seconds to show. */
export const STEP_LIMIT_MS = 120_000;
const SHOW_LIMIT_MS = 60_000;
const WINDOW_MS = 15_000;
/** One live run read an old state for 60 seconds, so the final read holds longer. */
const FINAL_HOLD_MS = 65_000;
/** A lost write can land after its request, so one more read leaves this long after the hold. */
const LATER_READ_MS = 180_000;
const RESTORE_ROUNDS = 3;
/** A missing right, a conflict, and a limit. A run never goes around one. */
export const STOP_STATUSES = [403, 412, 429];
/** The API counts a limit per minute, and a break of the network outlasts a second. */
const ROUND_WAIT_MS = 60_000;
/** A token lasts one hour. */
const CLIENT_AGE_MS = 30 * 60_000;

export function holdsOnly(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value).length > 0 &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function isUserBody(data) {
  if (!holdsOnly(data, USER_FIELDS)) return false;
  if (!('customSchemas' in data)) return true;
  return (
    holdsOnly(data.customSchemas, [CATEGORY]) &&
    holdsOnly(data.customSchemas[CATEGORY], ATTRIBUTES)
  );
}

/**
 * The requests of the first two checks. A user write names the test user, never the delegated
 * subject. A schema write names the category CcLiveAccount. Nothing deletes a user.
 */
export function allowsRequest(request, { baseUrl, testUser, subject }) {
  const { method, url, data } = request;
  const user = userUrl(baseUrl, testUser);
  const schemas = schemasUrl(baseUrl);
  const category = `${schemas}/${CATEGORY}`;
  const allowed = {
    GET: [
      user,
      category,
      `${baseUrl}/users`,
      `${baseUrl}/customer/my_customer/orgunits`,
    ].includes(url),
    POST: url === schemas && data?.schemaName === CATEGORY,
    DELETE: url === category,
    PATCH:
      url === user &&
      testUser.toLowerCase() !== subject.toLowerCase() &&
      isUserBody(data),
  };
  allowed.PUT = allowed.PATCH;
  return allowed[method] === true;
}

/** Refuse every request outside the check. A check with other requests brings its own `allows`. */
export function requireRequest(request, target) {
  if ((target.allows ?? allowsRequest)(request, target) !== true)
    throw halt('request-refused');
}

/**
 * A frozen copy of a value, with each property read once. A guard and the JSON text can read a
 * getter, an inherited or a hidden property, a symbol key, a function such as `toJSON`, and an
 * object of a class in two ways. So each of them ends the request.
 */
function plainCopy(value) {
  const plainTypes = ['string', 'number', 'boolean', 'undefined'];
  if (value === null || plainTypes.includes(typeof value)) return value;
  const isList = Array.isArray(value);
  const prototypes = isList ? [Array.prototype] : [Object.prototype, null];
  if (!prototypes.includes(Object.getPrototypeOf(value)))
    throw halt('request-refused');
  const properties = Object.getOwnPropertyDescriptors(value);
  // The length is the one hidden property of a plain list.
  if (isList) delete properties.length;
  const entries = Reflect.ownKeys(properties).map((key, index) => {
    const property = properties[key];
    if (
      typeof key !== 'string' ||
      !property.enumerable ||
      !('value' in property) ||
      // gaxios also drops `undefined` from a list, so it counts as a gap.
      (isList && (key !== String(index) || property.value === undefined))
    )
      throw halt('request-refused');
    return [key, plainCopy(property.value)];
  });
  return Object.freeze(
    isList ? entries.map(([, one]) => one) : Object.fromEntries(entries),
  );
}

/**
 * One frozen copy of a request. The guard reads it and the client sends it, so nothing changes
 * between the two. Not every guard reads a query, or a body beside a read or a delete. So only a
 * read can have a query, and only a create or a change can have a body.
 */
export function readRequest(options) {
  const request = plainCopy(options);
  const { method, data, params } = request;
  const queryNames = [...new URLSearchParams(params).keys()];
  // The JSON text drops or changes some values, such as `undefined` and `NaN`.
  const jsonBody = data && JSON.parse(JSON.stringify(data));
  if (
    // `allowed[method]` of `allowsRequest` finds the entry `GET` for the list `['GET']` too.
    typeof method !== 'string' ||
    // Google reads `$httpMethod` in a query as the method.
    queryNames.some((name) => name.startsWith('$')) ||
    (params !== undefined && method !== 'GET') ||
    (data !== undefined && ['GET', 'DELETE'].includes(method)) ||
    !isDeepStrictEqual(data, jsonBody)
  )
    throw halt('request-refused');
  return request;
}

/** The result of a promise. Its own time limit ends the wait with the code `timeout`. */
export async function within(promise, timeoutMs) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(halt('timeout')), timeoutMs);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One guarded request with its own time limit. Every request of this check leaves here.
 * A lost answer, a thrown fault, and the time limit become a result without a status.
 * Another script brings its own guard.
 */
export async function send(
  client,
  request,
  target,
  timeoutMs,
  guard = requireRequest,
) {
  const sent = readRequest(request);
  guard(sent, target);
  try {
    return await within(perform(client, sent, timeoutMs), timeoutMs);
  } catch (error) {
    return { httpStatus: null, errorReason: failureCode(error) };
  }
}

/** The reason that forbids every write on the test user, or null. A missing field admits nobody. */
export function accountRefusal(result, { subject, testUser }) {
  if (result.httpStatus === 404) return 'user-not-found';
  if (!isOk(result)) return 'account-read-failed';
  const user = result.body ?? {};
  const misses = (type) => (name) => typeof user[name] !== type;
  if (
    ['id', 'primaryEmail', 'orgUnitPath'].some(misses('string')) ||
    ['isAdmin', 'isDelegatedAdmin', 'suspended', 'archived'].some(
      misses('boolean'),
    )
  )
    return 'account-read-incomplete';
  const addresses = [
    user.primaryEmail,
    ...(user.aliases ?? []),
    ...(user.nonEditableAliases ?? []),
  ].map((address) => String(address).toLowerCase());
  if (addresses.includes(subject.toLowerCase()))
    return 'user-is-delegated-subject';
  // Google also finds a user by an alias, so the address can name another user.
  if (addresses[0] !== testUser.toLowerCase())
    return 'user-has-another-address';
  if (user.isAdmin || user.isDelegatedAdmin) return 'user-is-administrator';
  if (user.suspended) return 'user-is-suspended';
  return user.archived ? 'user-is-archived' : null;
}

function samePath(seen, wanted) {
  if (seen === wanted) return true;
  return String(seen).toLowerCase() === wanted.toLowerCase()
    ? 'only without letter case'
    : false;
}

/** Whether the user resource holds each requested field. An unreadable resource holds none. */
export function holdsState(user, data) {
  const readable = typeof user?.id === 'string';
  const values = user?.customSchemas?.[CATEGORY] ?? {};
  const holds = {};
  for (const name of ['suspended', 'changePasswordAtNextLogin'])
    if (name in data) holds[name] = readable && user[name] === data[name];
  if ('orgUnitPath' in data)
    holds.orgUnitPath =
      readable && samePath(user.orgUnitPath, data.orgUnitPath);
  for (const [name, value] of Object.entries(
    data.customSchemas?.[CATEGORY] ?? {},
  ))
    holds[name] = readable && (values[name] ?? null) === value;
  return holds;
}

/**
 * Compare the unit paths of the users with the paths of `orgunits.list`, as the checks L2 and L3
 * of the OU design do. `withoutUnit` counts each path that no unit holds in the same letter case.
 * `onlyWithoutLetterCase` counts the part of them that a unit holds in another letter case.
 */
export function comparePaths(userPaths, unitPaths) {
  const paths = [...new Set(userPaths)];
  const units = new Set(unitPaths);
  const folded = new Set(unitPaths.map((path) => path.toLowerCase()));
  const absent = paths.filter((path) => !units.has(path));
  return {
    distinctPaths: paths.length,
    withoutUnit: absent.length,
    onlyWithoutLetterCase: absent.filter((path) =>
      folded.has(String(path).toLowerCase()),
    ).length,
  };
}

/** A text as JSON writes it, without its two quotes. */
const escaped = (text) => JSON.stringify(text).slice(1, -1);

/**
 * Remove each secret from a JSON text: as it is, escaped by JSON once more, and in each base64 text
 * that holds one of the two. A base64 text can follow another sign, so it is read from four places.
 */
function withoutSecrets(json, secrets) {
  const forms = secrets.flatMap((secret) => [secret, escaped(secret)]);
  const holds = (run, form) =>
    [0, 1, 2, 3].some((start) =>
      Buffer.from(run.slice(start), 'base64').includes(form),
    );
  return forms
    .reduce((text, form) => text.split(escaped(form)).join(REMOVED), json)
    .replace(/[\w+/-]{4,}/g, (run) =>
      forms.some((form) => holds(run, form)) ? REMOVED : run,
    );
}

/**
 * Replace each tenant value of the run, in the keys and in the values. The four identifiers take
 * the placeholders of check L4. The user ID, the domains, and the unit paths follow. A unit path
 * can be a part of a constant, such as the command. A changed constant is wrong, and it shows the
 * name of the unit. So a unit path is replaced only where it is the whole value. Each form of a
 * secret goes too, wherever it stands.
 */
export function sanitize(evidence, identifiers) {
  const {
    subject,
    testUser,
    clientId,
    user,
    unitPaths,
    secrets = [],
  } = identifiers;
  const json = withoutSecrets(JSON.stringify(evidence), secrets);
  const text = sanitizeEvidence(json, {
    customerId: user?.customerId,
    subject,
    testUser,
    clientId,
  });
  const pairs = [
    ...(user?.id ? [[user.id, 'user-id']] : []),
    ...[subject, testUser].map((address) => [
      address.split('@')[1],
      'example.org',
    ]),
    ...unitPaths
      .filter((path) => path !== '/')
      .map((path) => [JSON.stringify(path), '"/unit"']),
  ];
  return JSON.parse(
    pairs.reduce((left, [from, to]) => left.split(from).join(to), text),
  );
}

const limitations = [
  'The answers settle one test user of one domain on the day of the run.',
  'The check writes only the status, the unit, and the CcLiveAccount values of that user. No body holds a password field.',
  'Each time starts at the answer of a write and ends at the first read that shows the new state. The check waits one second between two reads.',
  'The domain has no ChromeOS device, so the device half of the checks L2 and L3 of the OU design stays open.',
  'A unit reads /first-unit or /other-unit. The evidence holds the values that the check writes. Of the other account fields it holds only suspensionReason.',
];

/** A planned end of the steps. The code becomes the outcome of the evidence. */
export function halt(code) {
  return Object.assign(new Error(code), { code });
}

function valuesBody(One, Two) {
  return { customSchemas: { [CATEGORY]: { One, Two } } };
}

/**
 * An abort signal for each stop signal and each stray error of the process. The handlers keep the
 * process alive, so a second signal does not end the restore.
 */
export function stopOnSignals(events = process) {
  const controller = new AbortController();
  for (const name of [
    'SIGINT',
    'SIGTERM',
    'SIGHUP',
    'uncaughtException',
    'unhandledRejection',
  ])
    events.on(name, () => controller.abort(halt(`stop-${name}`)));
  return controller.signal;
}

/** The evidence file of a run, named by the check and by the UTC date of the run. */
function evidencePath(check, recordedAt) {
  return `deployment/evidence/${check.name}-live-${recordedAt.slice(0, 10)}.json`;
}

/**
 * The first check. Another check brings its own object with `steps`, and it shares each stop,
 * the request guard, the sanitizer, and the restore of `runCheck`.
 */
export const accountCheck = {
  name: 'user-account',
  usage,
  scopes: SCOPES,
  limitations,
  /** The parts of the evidence that only this check writes. */
  sections: () => ({
    findings: {},
    orgUnits: null,
    userPaths: null,
    steps: [],
  }),
  summarize: (evidence) => ({ findings: findingsOf(evidence) }),
};

/**
 * Run the steps of a check, restore the user, and write the sanitized evidence.
 * The options replace the transport, the clock, and the output in the unit test.
 */
export async function runCheck(credential, options = {}, check = accountCheck) {
  const { testUser, stopSignal } = options;
  const { subject } = credential;
  if (typeof testUser !== 'string' || !testUser.includes('@'))
    throw new Error('The test user address is missing.');
  const clock = options.clock ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const warn = options.warn ?? console.error;
  const clientFor =
    options.clientFor ?? ((scope) => singleScopeClient(credential, scope));
  const stepTimeoutMs = options.stepTimeoutMs ?? 25_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 20_000;
  const startedAt = clock();
  const recordedAt = new Date(startedAt).toISOString();
  const output = options.output ?? evidencePath(check, recordedAt);
  const baseUrl = options.baseUrl ?? DIRECTORY;
  const user = userUrl(baseUrl, testUser);
  const schemas = schemasUrl(baseUrl);
  const category = `${schemas}/${CATEGORY}`;
  const readAccount = {
    method: 'GET',
    url: user,
    params: { projection: 'full' },
  };
  const readCategory = { method: 'GET', url: category };

  const evidence = {
    schemaVersion: 1,
    check: check.name,
    // A killed process leaves this status in the file.
    status: 'unfinished',
    outcome: null,
    stoppedBy: null,
    recordedAt,
    sourceRevision: revision(),
    nodeVersion: process.version,
    customerId: CUSTOMER_PLACEHOLDER,
    subject: SUBJECT_PLACEHOLDER,
    testUser: TEST_USER_PLACEHOLDER,
    clientId: CLIENT_ID_PLACEHOLDER,
    category: CATEGORY,
    scopes: Object.values(check.scopes),
    command: check.usage.replace('Usage: ', ''),
    ...check.sections(),
    accountComparison: { afterLastStep: null, afterRestore: null },
    cleanup: [],
    finalRead: null,
    restored: null,
    limitations: check.limitations,
    durationMs: 0,
  };
  const clients = {};
  const clientSince = {};
  const state = {
    /** The first read of the user. It stays in memory. */
    first: null,
    /** The last readable read of the user. */
    now: null,
    /** An existing unit that differs from the first unit, or null. */
    other: null,
    unitPaths: [],
    /** Each password that a check made. They stay in memory, for the guard and the sanitizer. */
    secrets: [],
    // A flag turns true before its request leaves, because a lost answer proves nothing.
    userWritten: false,
    valuesWritten: false,
    passwordChangeWritten: false,
    categoryWritten: false,
  };
  const { allows } = check;
  const target = { baseUrl, testUser, subject, allows, state };

  /** One single-scope client for each kind of request, with its own time limit. */
  const openClient = async (name) => {
    const opened = clientFor(check.scopes[name]);
    clients[name] = await within(opened, cleanupTimeoutMs);
    clientSince[name] = clock();
  };
  /** Replace each old client. A failure keeps the client, because its token can still work. */
  const renewClients = async () => {
    for (const name of Object.keys(clients))
      if (clock() - clientSince[name] >= CLIENT_AGE_MS)
        await openClient(name).catch(() => undefined);
  };
  const stopIfAsked = () => {
    if (stopSignal?.aborted) throw stopSignal.reason;
  };
  const pause = async (ms) => {
    await sleep(ms);
    stopIfAsked();
  };
  /** One request of the steps. After a stop signal no request leaves. */
  const ask = async (client, request) => {
    stopIfAsked();
    return await send(clients[client], request, target, stepTimeoutMs);
  };
  /** The first missing right, conflict, or limit ends the steps, and the evidence names it. */
  const requireAllowed = (at, request, { httpStatus, errorReason = null }) => {
    if (!STOP_STATUSES.includes(httpStatus)) return;
    evidence.stoppedBy = { at, request, httpStatus, errorReason };
    throw halt(`http-${httpStatus}`);
  };
  /** One read of the setup. */
  const readSetup = async (client, request) => {
    const result = await ask(client, request);
    requireAllowed('setup', `read ${client}`, result);
    return result;
  };
  /** One write on the test user. A flag turns true before the request leaves. */
  const write = async (method, data) => {
    stopIfAsked();
    state.userWritten = true;
    state.valuesWritten ||= 'customSchemas' in data;
    return await ask('user', { method, url: user, data });
  };
  const readBack = (fields = READ_BACK_FIELDS) =>
    ask('user', { ...readAccount, params: { projection: 'full', fields } });
  const absent = (result) => result.httpStatus === 404;
  const shows = (data) => (result) =>
    isOk(result) && Object.values(holdsState(result.body, data)).every(Boolean);

  /**
   * Read at once, then after each pause, until the state shows without a break for `holdMs` and
   * `minMs` is over, or the limit ends. A failed read shows nothing. When `shown` answers null, a
   * read proves neither state: it keeps the hold, and it ends the watch only `graceMs` after the
   * limit.
   */
  const watch = async (
    read,
    shown,
    { limitMs, holdMs = 0, minMs = 0, graceMs = 0, pauseMs = () => 1000, wait },
  ) => {
    const start = clock();
    const bodies = [];
    const times = [];
    const proofs = [];
    let shownAt = null;
    for (let reads = 1; ; reads += 1) {
      const result = await read();
      const elapsed = clock() - start;
      const proof = shown(result);
      if (isOk(result)) {
        bodies.push(result.body);
        times.push(elapsed);
        proofs.push(proof);
      }
      if (proof !== null) shownAt = proof ? (shownAt ?? elapsed) : null;
      const heldMs = proof && shownAt !== null ? elapsed - shownAt : null;
      const done = heldMs !== null && heldMs >= holdMs && elapsed >= minMs;
      const ended = elapsed >= limitMs + (proof === null ? graceMs : 0);
      if (done || ended) {
        const { httpStatus } = result;
        const good = { bodies, times, proofs };
        return { done, shownAt, heldMs, reads, ...good, httpStatus };
      }
      await wait(pauseMs(elapsed));
    }
  };

  /** Read the user until `shown` is true for the hold. A failed read proves neither state. */
  const watchUser = async (at, fields, shown, limits) => {
    const read = async () => {
      const result = await readBack(fields);
      requireAllowed(at, 'read', result);
      return result;
    };
    const proof = (result) => (isOk(result) ? shown(result) : null);
    return await watch(read, proof, { ...limits, wait: pause });
  };

  const unitName = (path) => {
    if (samePath(path, state.first.orgUnitPath)) return '/first-unit';
    if (state.other !== null && samePath(path, state.other))
      return '/other-unit';
    return path === UNKNOWN_UNIT ? path : '/another-unit';
  };

  /**
   * One write of a step. An accepted change is read until it shows. A refused change, and each
   * probe of steps 7 and 8, is read for 15 seconds, to see whether Google kept a part of it.
   * The later steps build on a `needed` change, so its failure ends the steps.
   */
  const step = async (
    number,
    method,
    data,
    { needed = false, probe = false } = {},
  ) => {
    const before = state.now;
    const result = await write(method, data);
    const entry = {
      step: number,
      action: method === 'PUT' ? 'users.update' : 'users.patch',
      requested: {
        ...data,
        ...('orgUnitPath' in data
          ? { orgUnitPath: unitName(data.orgUnitPath) }
          : {}),
      },
      httpStatus: result.httpStatus,
      errorReason: result.errorReason ?? null,
    };
    evidence.steps.push(entry);
    if (isOk(result))
      Object.assign(entry, {
        answerKeys: answerShape(result.body).keys ?? [],
        answerHolds: holdsState(result.body, data),
        answerSuspensionReason: result.body?.suspensionReason ?? null,
      });
    else if (!isRefusal(result.httpStatus))
      throw halt(`step-${number}-without-answer`);

    const change = isOk(result) && !probe;
    const seen = await watch(
      () => readBack(),
      change ? shows(data) : () => false,
      { limitMs: change ? STEP_LIMIT_MS : WINDOW_MS, wait: pause },
    );
    const last = seen.bodies.at(-1);
    if (last === undefined) throw halt(`step-${number}-without-read`);
    state.now = last;
    entry.reads = seen.reads;
    if (change)
      Object.assign(entry, {
        shown: seen.done,
        shownAfterSeconds: seconds(seen.shownAt),
        readHolds: holdsState(last, data),
        readSuspensionReason: last.suspensionReason ?? null,
        valuesBefore: Object.keys(before.customSchemas?.[CATEGORY] ?? {}),
      });
    else
      Object.assign(entry, {
        statusChanged: last.suspended !== before.suspended,
        unitChanged: last.orgUnitPath !== before.orgUnitPath,
        readsWithChangedStatus: seen.bodies.filter(
          (body) => body.suspended !== before.suspended,
        ).length,
      });
    if (needed && !seen.done) throw halt(`step-${number}-not-shown`);
  };

  /** The unit path of every user, from every page. */
  const readUserPaths = async () => {
    const paths = [];
    let pages = 0;
    let pageToken;
    do {
      const result = await ask('users', {
        method: 'GET',
        url: `${baseUrl}/users`,
        params: {
          customer: 'my_customer',
          maxResults: 500,
          fields: 'nextPageToken,users(orgUnitPath)',
          ...(pageToken ? { pageToken } : {}),
        },
      });
      if (!isOk(result))
        return { errorReason: result.errorReason ?? result.httpStatus };
      for (const { orgUnitPath } of result.body?.users ?? [])
        paths.push(orgUnitPath);
      pageToken = result.body?.nextPageToken;
      pages += 1;
    } while (pageToken);
    return {
      pages,
      users: paths.length,
      ...comparePaths(paths, state.unitPaths),
    };
  };

  /** Create the clients and read the units. It reads only. */
  const openUnits = async () => {
    if (testUser.toLowerCase() === subject.toLowerCase())
      throw halt('user-is-delegated-subject');
    for (const name of Object.keys(check.scopes))
      await openClient(name).catch(() => {
        throw halt(`client-${name}-refused`);
      });

    const listed = await readSetup('units', {
      method: 'GET',
      url: `${baseUrl}/customer/my_customer/orgunits`,
      params: ORG_UNIT_PARAMS,
    });
    const units = listed.body?.organizationUnits;
    evidence.orgUnits = {
      type: ORG_UNIT_PARAMS.type,
      httpStatus: listed.httpStatus,
      errorReason: listed.errorReason ?? null,
    };
    if (!isOk(listed) || !Array.isArray(units))
      throw halt('org-units-read-failed');
    state.unitPaths = units.map((unit) => unit.orgUnitPath);
    const roots = units.filter((unit) => unit.parentOrgUnitId === undefined);
    Object.assign(evidence.orgUnits, {
      entries: units.length,
      entriesWithoutParent: roots.length,
      rootWithoutParent: roots.some((unit) => unit.orgUnitPath === '/'),
    });
  };

  /** Read the account and the category. Each stop comes before the first write. */
  const openAccount = async () => {
    const first = await readSetup('user', readAccount);
    const refusal = accountRefusal(first, target);
    if (refusal !== null) throw halt(refusal);
    state.first = first.body;
    state.now = first.body;
    const held = await readSetup('schemas', readCategory);
    if (isOk(held)) throw halt('category-exists');
    if (!absent(held)) throw halt('category-read-failed');
    if (state.unitPaths.some((path) => samePath(path, UNKNOWN_UNIT)))
      throw halt('unknown-unit-exists');
    const firstUnit = first.body.orgUnitPath;
    state.other =
      state.unitPaths.find((path) => !samePath(path, firstUnit)) ?? null;
  };

  /** Insert the category and read until it shows. */
  const openCategory = async () => {
    stopIfAsked();
    state.categoryWritten = true;
    const inserted = await ask('schemas', {
      method: 'POST',
      url: schemas,
      data: {
        schemaName: CATEGORY,
        displayName: 'CC live account',
        fields: ATTRIBUTES.map((fieldName) => ({
          fieldName,
          fieldType: 'STRING',
          displayName: `CC ${fieldName}`,
          readAccessType: 'ADMINS_AND_SELF',
        })),
      },
    });
    // A refusal proves that this run created no category, so the cleanup deletes none.
    if (isRefusal(inserted.httpStatus)) state.categoryWritten = false;
    requireAllowed('setup', 'write schemas', inserted);
    if (!isOk(inserted)) throw halt('category-insert-failed');
    const read = () => readSetup('schemas', readCategory);
    const created = await watch(read, isOk, {
      limitMs: SHOW_LIMIT_MS,
      wait: pause,
    });
    if (!created.done) throw halt('category-not-shown');
  };

  /** The steps of the first check. Part A reads only, and part B writes. */
  const runSteps = async () => {
    await openUnits();
    evidence.userPaths = await readUserPaths();
    await openAccount();
    await openCategory();
    const firstUnit = state.first.orgUnitPath;

    await step(1, 'PATCH', { suspended: true }, { needed: true });
    await step(2, 'PATCH', { suspended: true });
    await step(3, 'PATCH', { suspended: false }, { needed: true });
    if (state.other === null)
      evidence.steps.push({
        step: 4,
        notPossible: 'The domain holds one organization unit.',
      });
    else await step(4, 'PATCH', { orgUnitPath: state.other }, { needed: true });
    /** The three kinds in one body. Each kind changes the last state that a read showed. */
    const mixed = (One, Two) => ({
      suspended: !state.now.suspended,
      ...(state.other === null
        ? {}
        : {
            orgUnitPath: samePath(state.now.orgUnitPath, firstUnit)
              ? state.other
              : firstUnit,
          }),
      ...valuesBody(One, Two),
    });
    await step(5, 'PATCH', mixed('first value', 'second value'));
    await step(6, 'PUT', mixed('changed value', null));
    for (const [number, method] of [
      [7, 'PATCH'],
      [8, 'PUT'],
    ]) {
      // The user is active before each probe.
      if (state.now.suspended)
        await step(
          `before-${number}`,
          'PATCH',
          { suspended: false },
          { needed: true },
        );
      await step(
        number,
        method,
        { suspended: true, orgUnitPath: UNKNOWN_UNIT },
        { probe: true },
      );
    }
    const last = await ask('user', readAccount);
    if (isOk(last))
      evidence.accountComparison.afterLastStep = accountComparison(
        state.first,
        last.body,
      );
  };

  /** Record one part of the restore with its seconds, so no wait stays without a record. */
  const timed = async (entry, work) => {
    const start = clock();
    evidence.cleanup.push(entry);
    const result = await work(entry);
    entry.seconds = seconds(clock() - start);
    return result;
  };

  /**
   * Read the restored state for more than 60 seconds, and once more 3 minutes later. Return each
   * part that the reads do not prove. The later read ends at its first answer, because a second
   * answer can come from an older copy.
   */
  const readRestored = async () => {
    const { orgUnitPath, changePasswordAtNextLogin } = state.first;
    const restored = {
      suspended: false,
      orgUnitPath,
      // A check that writes this field ends without a forced password change.
      changePasswordAtNextLogin:
        !state.passwordChangeWritten && changePasswordAtNextLogin,
      ...valuesBody(null, null),
    };
    const observe = (wait, client, request, shown, limits) =>
      timed({ wait }, async (entry) => {
        const read = () =>
          send(clients[client], request, target, cleanupTimeoutMs);
        const seen = await watch(read, shown, { ...limits, wait: sleep });
        entry.reads = seen.reads;
        entry.shownAfterSeconds = seconds(seen.shownAt);
        return seen;
      });
    /** The parts that one look at the account and at the category proves, and its record. */
    const look = (seen, category) => {
      const last = seen.bodies.at(-1);
      const holds = holdsState(last, restored);
      const values = ATTRIBUTES.every((name) => holds[name]);
      evidence.accountComparison.afterRestore = last
        ? accountComparison(state.first, last)
        : null;
      return {
        proven: {
          status: holds.suspended,
          unit: holds.orgUnitPath,
          'password change': holds.changePasswordAtNextLogin,
          values,
          category: absent(category),
        },
        // An unread account is unknown, so it records null.
        record: {
          httpStatus: seen.httpStatus,
          active: last ? holds.suspended : null,
          unit: last ? unitName(last.orgUnitPath) : null,
          forcedPasswordChange: last?.changePasswordAtNextLogin ?? null,
          holdsValue: last ? !values : null,
          categoryHttpStatus: category.httpStatus,
        },
      };
    };

    const hold = await observe(
      'final read',
      'user',
      readAccount,
      shows(restored),
      { limitMs: 3 * SHOW_LIMIT_MS, holdMs: FINAL_HOLD_MS },
    );
    const heldUntil = clock();
    const gone = await observe(
      'category read',
      'schemas',
      readCategory,
      absent,
      {
        limitMs: SHOW_LIMIT_MS,
      },
    );
    const now = look(hold, gone);
    evidence.finalRead = {
      ...now.record,
      heldForSeconds: hold.done ? seconds(hold.heldMs) : 0,
      later: null,
    };
    const parts = [{ ...now.proven, 'final read': hold.done }];
    if (hold.done && gone.done) {
      await timed({ wait: 'before the later read' }, () =>
        sleep(LATER_READ_MS),
      );
      const account = await observe('later read', 'user', readAccount, isOk, {
        limitMs: SHOW_LIMIT_MS,
      });
      const afterSeconds = seconds(clock() - heldUntil);
      const category = await observe(
        'later category read',
        'schemas',
        readCategory,
        (result) => isOk(result) || absent(result),
        { limitMs: SHOW_LIMIT_MS },
      );
      const later = look(account, category);
      evidence.finalRead.later = { ...later.record, afterSeconds };
      parts.push({
        ...later.proven,
        'later read': account.done && category.done,
      });
    }
    return parts.flatMap((part) =>
      Object.keys(part).filter((name) => !part[name]),
    );
  };

  /**
   * Restore the user and remove the category, in at most three rounds. Return the parts that stay
   * unproven. A stop signal does not reach this function, and a failed call does not stop the
   * next one. A read can lag behind a write, so a read alone proves nothing: each part also needs
   * an accepted call.
   */
  const restore = async () => {
    const repair = (part, client, request, accepts = isOk) =>
      timed({ part, method: request.method }, async (entry) => {
        const result = await send(
          clients[client],
          request,
          target,
          cleanupTimeoutMs,
        ).catch((error) => ({
          httpStatus: null,
          errorReason: failureCode(error),
        }));
        entry.httpStatus = result.httpStatus;
        entry.errorReason = result.errorReason ?? null;
        return accepts(result);
      });
    const change = (method, data) => ({ method, url: user, data });
    let removed = !state.categoryWritten;
    for (let round = 1; ; round += 1) {
      await renewClients();
      const accepted = {};
      if (state.userWritten) {
        accepted.status = await repair(
          'status',
          'user',
          change('PATCH', { suspended: false }),
        );
        accepted.unit = await repair(
          'unit',
          'user',
          change('PATCH', { orgUnitPath: state.first.orgUnitPath }),
        );
      }
      if (state.passwordChangeWritten)
        accepted['password change'] = await repair(
          'password change',
          'user',
          change('PATCH', { changePasswordAtNextLogin: false }),
        );
      // A check can add writes of its own to the restore, each with its own rule for the answer.
      for (const [part, request, accepts] of check.repairs?.(target) ?? [])
        accepted[part] = await repair(part, 'user', request, accepts);
      // The delete also drops the values (check L4), so an accepted delete covers this part.
      if (state.valuesWritten && !removed)
        await repair('values', 'user', change('PUT', valuesBody(null, null)));
      removed ||= await repair(
        'category',
        'schemas',
        { method: 'DELETE', url: category },
        (result) => isOk(result) || absent(result),
      );
      accepted.category = removed;
      const refused = Object.keys(accepted).filter((part) => !accepted[part]);
      if (refused.length === 0 || round === RESTORE_ROUNDS) {
        const open = [...new Set([...refused, ...(await readRestored())])];
        if (open.length === 0 || round === RESTORE_ROUNDS) return open;
        // A lost insert can land after a delete that found nothing, so the next round deletes again.
        removed = !open.includes('category');
      }
      await timed({ wait: 'before the next round' }, () =>
        sleep(ROUND_WAIT_MS),
      );
    }
  };

  /** Write the sanitized evidence. The rename leaves a whole file when the process is killed. */
  const save = async () => {
    Object.assign(evidence, check.summarize(evidence));
    evidence.durationMs = clock() - startedAt;
    const safe = sanitize(evidence, {
      subject,
      testUser,
      clientId: credential.serviceAccount.client_id,
      user: state.first,
      unitPaths: state.unitPaths,
      secrets: state.secrets,
    });
    await writeFile(`${output}.part`, `${JSON.stringify(safe, null, 2)}\n`);
    await rename(`${output}.part`, output);
    return safe;
  };

  try {
    await (check.steps ?? runSteps)({
      ask,
      clock,
      credential,
      evidence,
      openAccount,
      openCategory,
      openUnits,
      pause,
      readAccount,
      renewClients,
      requireAllowed,
      save,
      shows,
      startedAt,
      state,
      stopIfAsked,
      target,
      watchUser,
      write,
    });
    evidence.outcome = 'completed';
  } catch (error) {
    evidence.outcome = failureCode(error);
  } finally {
    if (state.userWritten || state.categoryWritten) {
      const open = await restore().catch(() => ['restore']);
      const note = open.includes('strong password')
        ? ' The password of the test user is not known.'
        : '';
      evidence.restored = open.length === 0;
      if (!evidence.restored)
        warn(
          `RESTORE FAILED. Not proven: ${open.join(', ')}.${note} Correct the test user and the category ${CATEGORY} by hand now.`,
        );
    }
  }

  evidence.status = verdict(evidence);
  return await save();
}

/** The answer to each question of the check. A question without an answer names its reason. */
function findingsOf(evidence) {
  const { orgUnits, userPaths, outcome } = evidence;
  const noAnswer = (reason) => ({
    answer: 'not possible',
    reason: String(reason ?? outcome),
  });
  const http = (entry) =>
    [`HTTP ${entry.httpStatus}`, entry.errorReason].filter(Boolean).join(' ');
  const allHeld = (holds) =>
    Object.values(holds).every(Boolean) ? 'yes' : 'no';
  const ofStep = (number, question, describe) => {
    const entry = evidence.steps.find((item) => item.step === number);
    if (entry === undefined || entry.notPossible)
      return { question, ...noAnswer(entry?.notPossible) };
    if (entry.httpStatus === null)
      return { question, ...noAnswer(`no answer: ${entry.errorReason}`) };
    return { question, ...describe(entry) };
  };
  const answered = (entry) => ({
    answer: entry.answerHolds ? allHeld(entry.answerHolds) : http(entry),
    suspensionReason: {
      answer: entry.answerSuspensionReason ?? null,
      read: entry.readSuspensionReason ?? null,
    },
    shownAfterSeconds: entry.shownAfterSeconds ?? null,
  });
  const probed = (entry) => ({
    answer: http(entry),
    statusChanged: entry.statusChanged ?? null,
    unitChanged: entry.unitChanged ?? null,
  });
  const carried = (entry) => {
    if (!entry.answerHolds) return probed(entry);
    if (entry.reads === undefined) return noAnswer();
    return {
      answer: entry.shown ? 'yes' : 'no',
      answerHoldsNewState: allHeld(entry.answerHolds),
      shownAfterSeconds: entry.shownAfterSeconds,
    };
  };
  const cleared = (entry) => {
    if (!entry.answerHolds) return { answer: http(entry) };
    if (entry.reads === undefined) return noAnswer();
    if (!entry.valuesBefore.includes('Two'))
      return noAnswer('The attribute held no value before step 6.');
    return { answer: entry.readHolds.Two ? 'cleared' : 'kept' };
  };
  const counted = (question, count, extra = {}) =>
    userPaths?.[count] === undefined
      ? { question, ...noAnswer(userPaths?.errorReason) }
      : { question, answer: userPaths[count], ...extra };
  const compared = evidence.accountComparison.afterRestore;
  const differ = Object.keys(compared ?? {}).filter(
    (name) => compared[name] === 'no',
  );
  return {
    orgUnitType: {
      question:
        'What does orgunits.list answer to the type of the built reader, and how many entries have no parent?',
      ...(orgUnits?.httpStatus
        ? {
            answer: http(orgUnits),
            entriesWithoutParent: orgUnits.entriesWithoutParent ?? null,
            rootWithoutParent: orgUnits.rootWithoutParent ?? null,
          }
        : noAnswer(orgUnits?.errorReason)),
    },
    userPathsWithoutUnit: counted(
      'How many unit paths of the users does no unit hold in the same letter case?',
      'withoutUnit',
      {
        distinctPaths: userPaths?.distinctPaths,
        users: userPaths?.users,
        pages: userPaths?.pages,
      },
    ),
    userPathsOnlyWithoutLetterCase: counted(
      'How many of these paths does a unit hold in another letter case?',
      'onlyWithoutLetterCase',
    ),
    suspend: ofStep(
      1,
      'Does the answer to PATCH suspended=true hold the new state?',
      answered,
    ),
    suspendAgain: ofStep(
      2,
      'What does Google answer to the same PATCH again?',
      (entry) => ({ ...answered(entry), answer: http(entry) }),
    ),
    reactivate: ofStep(
      3,
      'Does the answer to PATCH suspended=false hold the new state?',
      answered,
    ),
    move: ofStep(
      4,
      'Does the answer to PATCH orgUnitPath hold the new path?',
      answered,
    ),
    patchThreeKinds: ofStep(
      5,
      'Does one PATCH body carry the status, the unit, and the values?',
      carried,
    ),
    updateThreeKinds: ofStep(
      6,
      'Does one PUT body carry the status, the unit, and the values?',
      carried,
    ),
    updateNull: ofStep(
      6,
      'Does null in that PUT body clear an attribute?',
      cleared,
    ),
    patchUnknownUnit: ofStep(
      7,
      'What does Google answer to PATCH suspended=true with an unknown unit, and does the status change?',
      probed,
    ),
    updateUnknownUnit: ofStep(
      8,
      'What does Google answer to PUT suspended=true with an unknown unit, and does the status change?',
      probed,
    ),
    accountFields: {
      question:
        'Which account fields differ between the first read and the read after the restore?',
      ...(compared
        ? {
            answer: differ.length ? `differ: ${differ.join(', ')}` : 'none',
            canDiffer: CAN_DIFFER,
            unexpected: differ.filter((name) => !CAN_DIFFER.includes(name)),
          }
        : noAnswer()),
    },
  };
}

/** A run that wrote nothing is stopped. A run passes only with a proven restore. */
function verdict(evidence) {
  if (evidence.restored === null) return 'stopped';
  return evidence.outcome === 'completed' && evidence.restored
    ? 'passed'
    : 'failed';
}

/**
 * The command line of a check. The exit code is 0 only for a passed run.
 * The unit test passes its own arguments and options.
 */
export async function main(check, args = process.argv.slice(2), options = {}) {
  const [keyPath, subject, clientId, testUser] = args;
  if (!testUser) {
    console.error(check.usage);
    process.exitCode = 2;
    return;
  }
  const stopSignal = stopOnSignals();
  const serviceAccount = validateServiceAccount(
    JSON.parse(await readFile(keyPath, 'utf8')),
    clientId,
  );
  const evidence = await runCheck(
    { subject, serviceAccount },
    { ...options, testUser, stopSignal },
    check,
  );
  const { status, outcome, findings, tables, cleanup, finalRead } = evidence;
  const printed = { status, outcome, findings, tables, cleanup, finalRead };
  console.log(JSON.stringify(printed, null, 2));
  console.log(
    `Evidence written to ${evidencePath(check, evidence.recordedAt)}`,
  );
  if (status !== 'passed') process.exitCode = 1;
}

/**
 * Run the script that the command line names. The message of a JSON error repeats a part of the
 * key file, so only the code is printed.
 */
export async function runScript(scriptUrl, check, run = main) {
  if (!process.argv[1] || scriptUrl !== pathToFileURL(process.argv[1]).href)
    return;
  await run(check).catch((error) => {
    console.error(`The check failed: ${failureCode(error)}`);
    process.exitCode = 1;
  });
}

await runScript(import.meta.url, accountCheck);
