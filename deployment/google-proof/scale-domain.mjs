/**
 * Create, count, and remove a made-up district below the test root of a real Google domain.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs <seed|verify|remove> <key-file> <subject> <client-id> <domain> <root> [<users>]
 *
 * Real accounts and units stand outside the test root, and the Google permissions cover all of them.
 * `requireRequest` decides each request. It is the only protection of these accounts and units.
 * The rules and the order of a live run are in docs/testing/scale-domain.md.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  BATCH_DEFAULTS,
  quotaWaitAfter,
  validateServiceAccount,
} from '@campus/google-connection';
import {
  TOKEN_RENEWAL_MS,
  backoffDelay,
  classifyStatus,
} from '../../libs/google-connection/src/lib/batch.ts';
import {
  DIRECTORY,
  accountRefusal,
  halt,
  holdsOnly,
  runScript,
  sanitize,
  send,
  stopOnSignals,
  within,
} from './user-account-live.mjs';
import {
  CLIENT_ID_PLACEHOLDER,
  CUSTOMER_PLACEHOLDER,
  SCHEMA_SCOPE,
  SUBJECT_PLACEHOLDER,
  USER_SCOPE,
  failureCode,
  isOk,
  revision,
  schemasUrl,
  seconds,
  singleScopeClient,
  summarizeSchema,
  userUrl,
} from './user-clear-live.mjs';

const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs <seed|verify|remove> <key-file> <subject> <client-id> <domain> <root> [<users>]';

/** The one unit that the owner opened for made-up data (AGENTS.md). No other root starts a run. */
const ROOT_NAME = 'campus-commander-root';
const MOST_USERS = 2000;
/** One single-scope client for each collection. */
const SCOPES = {
  users: USER_SCOPE,
  units: 'https://www.googleapis.com/auth/admin.directory.orgunit',
  schemas: SCHEMA_SCOPE,
};
/** The shortest time from one request of a kind to the next one, below the limits of Google. */
const GAP_MS = {
  'create user': 125,
  'create unit': 1100,
  'delete user': 250,
  'delete unit': 1100,
};
/** The quota wait of the app, with its default limit. */
const QUOTA_WAIT = {
  quotaTimeLimitMs: 900_000,
  maxDelayMs: BATCH_DEFAULTS.maxDelayMs,
};
const TRIES = 8;
const POLL_MS = 10_000;
/** The time that a late list gets. */
const SHOWN_LIMIT_MS = 30 * 60_000;
/** A read showed an old state for 61 seconds (2026-12-25), so the last look leaves later. */
const SETTLE_MS = 65_000;

/** The only category that this script writes. */
export const CATEGORY = 'CcScale';
const CATEGORY_BODY = {
  schemaName: CATEGORY,
  displayName: 'CC scale',
  fields: [
    ['House', 'STRING'],
    ['Locker', 'INT64'],
    ['Joined', 'DATE'],
    ['Bus', 'BOOL'],
    ['Clubs', 'STRING', true],
  ].map(([fieldName, fieldType, multiValued = false]) => ({
    fieldName,
    fieldType,
    displayName: `CC ${fieldName}`,
    multiValued,
    readAccessType: 'ADMINS_AND_SELF',
  })),
};
const FIELD_NAMES = CATEGORY_BODY.fields.map(({ fieldName }) => fieldName);
/** The only keys of a user body. A recovery field, a phone number, and each other key stay out. */
const PERSON_KEYS = [
  'primaryEmail',
  'name',
  'password',
  'orgUnitPath',
  'suspended',
  'customSchemas',
];

const SCHOOLS = [1, 2, 3, 4].map((number) => `CC School ${number}`);
const GRADES = [
  'Kindergarten',
  ...[1, 2, 3, 4, 5, 6, 7].map((number) => `Grade ${number}`),
];
/** The first five people of a school sit in the unit of the school, so five users need one unit. */
const OFFICE = 5 * SCHOOLS.length;
const STAFF = 150;
/** The first names hold each special case, so a seed of five users proves them all. */
const GIVEN =
  'Zoë Avery Mary-Ann Bo José Ada Ben Cora Dev Ella Finn Gia Hugo Iris Jack Kira Leo Mina Noah Opal Priya Quinn Rosa Sam Tara Uma Vera Wes Xena Yara Zane Amir Bella Carl Dina Eli Fay Gus Hana Ivan'.split(
    ' ',
  );
const FAMILY =
  "Núñez Alder O'Rowan Featherington-Bartholomew-Cholmondeleigh Ash-Birch Aspen Bay Beech Briar Brook Cedar Clover Cypress Dale Elder Elm Fern Field Flint Ford Glen Grove Hazel Heath Hill Holly Ivy Juniper Lake Larch Laurel Linden Maple Marsh Meadow Moss Oak Olive Pine Poplar Reed Ridge River Rowan Sage Spruce Stone Thorn Willow Wren".split(
    ' ',
  );

/** The units of the district, each parent before its children. */
export const unitsOf = (root) =>
  SCHOOLS.flatMap((school) => [
    `${root}/${school}`,
    ...['Staff', ...GRADES].map((name) => `${root}/${school}/${name}`),
  ]);

/** The made-up person of a number. Each run builds the same person again. The body holds no password. */
export function personOf(number, { domain, root }) {
  const index = number - 1;
  const student = index - STAFF;
  const school = `${root}/${SCHOOLS[index < OFFICE ? Math.floor(index / 5) : index % 4]}`;
  const unit = student < 0 ? 'Staff' : GRADES[Math.floor(student / 4) % 8];
  // The person 2 has the name of the person 1.
  const named = number === 2 ? 0 : index;
  return {
    primaryEmail: `cc-test-${number}@${domain}`,
    name: {
      givenName: GIVEN[named % GIVEN.length],
      familyName:
        FAMILY[(named + Math.floor(named / GIVEN.length)) % FAMILY.length],
    },
    orgUnitPath: index < OFFICE ? school : `${school}/${unit}`,
    suspended: number % 40 === 5,
    customSchemas: {
      [CATEGORY]: {
        House: ['Red', 'Blue', 'Green', 'Gold'][index % 4],
        Locker: number,
        Joined: `${2019 + (index % 8)}-09-01`,
        Bus: index % 2 === 0,
        Clubs: [{ value: 'Chess' }, { value: 'Choir' }],
      },
    },
  };
}

/** A read can differ in these fields without a change of an administrator. */
const VOLATILE = [
  'etag',
  'lastLoginTime',
  'thumbnailPhotoEtag',
  'thumbnailPhotoUrl',
];
const stable = (value) => {
  // Google can answer a list, such as the aliases, in another order.
  if (Array.isArray(value))
    return value.map((one) => JSON.stringify(stable(one))).sort();
  if (value === null || typeof value !== 'object') return value;
  const names = Object.keys(value).filter((name) => !VOLATILE.includes(name));
  return Object.fromEntries(
    names.sort().map((name) => [name, stable(value[name])]),
  );
};
/** The digest of an ID or of a resource. The order of the keys and of a list decides nothing. */
export const fingerprint = (value) =>
  createHash('sha256')
    .update(JSON.stringify(stable(value)))
    .digest('hex');

const lower = (value) => String(value).toLowerCase();

/** Google also finds a user by an address, and a unit by its path. Only a plain ID names one. */
const USER_ID = /^[\w-]+$/;
const UNIT_ID = /^id:[\w-]+$/;
const isId = (id, form) => typeof id === 'string' && form.test(id);
/** The digest of an ID. Another letter case gives the same digest, so it hides no outside ID. */
const idDigest = (id) => fingerprint(lower(id));

/** The segments of a unit path in lower case, or null for a path that can name another unit. */
function segmentsOf(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  const segments = lower(path).slice(1).split('/');
  const isPlain = (segment) =>
    /^[^%\\]+$/.test(segment) && segment !== '.' && segment !== '..';
  return segments.every(isPlain) ? segments : null;
}

/** The levels of a path below the root. The root has 0, and a path outside has null. */
function levelBelow(root, path) {
  const top = segmentsOf(root);
  const segments = segmentsOf(path);
  if (top === null || segments === null) return null;
  return top.every((segment, index) => segment === segments[index])
    ? segments.length - top.length
    : null;
}

function isTestAddress(address, domain) {
  if (typeof address !== 'string') return false;
  const [local, ...rest] = lower(address).split('@');
  return /^cc-test-[1-9]\d*$/.test(local) && rest.join('@') === domain;
}

/** The names and the types of the fields, in one order. */
const shapeOf = (schema) => {
  const { schemaName, fields = [] } = summarizeSchema(schema) ?? {};
  const shapes = fields.map((field) => Object.values(field).join(' '));
  return [schemaName, ...shapes.sort()].join();
};
const isOwnCategory = (schema) => shapeOf(schema) === shapeOf(CATEGORY_BODY);

/** The reason that a user is no test user, or null. The ID, the address, and the unit decide. */
function strangerReason(user, { domain, root, outside }) {
  const { id, primaryEmail, orgUnitPath } = user;
  if (!isId(id, USER_ID)) return 'id';
  if (outside.has(idDigest(id))) return 'outside-id';
  if (!isTestAddress(primaryEmail, domain)) return 'address';
  return levelBelow(root, orgUnitPath) === null ? 'unit' : null;
}

/** The reason that forbids a delete of the user of a fresh read, or null. */
function deleteRefusal(user, scope) {
  const refusal = accountRefusal(
    { httpStatus: 200, body: user },
    { subject: scope.subject, testUser: String(user.primaryEmail) },
  );
  return [null, 'user-is-suspended', 'user-is-archived'].includes(refusal)
    ? strangerReason(user, scope)
    : refusal;
}

const placesOf = (baseUrl) => ({
  users: `${baseUrl}/users`,
  units: `${baseUrl}/customer/my_customer/orgunits`,
  schemas: schemasUrl(baseUrl),
});

const isPerson = (data) =>
  holdsOnly(data, PERSON_KEYS) &&
  holdsOnly(data.name, ['givenName', 'familyName']) &&
  holdsOnly(data.customSchemas, [CATEGORY]) &&
  holdsOnly(data.customSchemas[CATEGORY], FIELD_NAMES);

/**
 * The one decision on each request. A request leaves only when a rule below admits it. A delete
 * carries `fresh`, the read of the same resource that left right before it. The unit and the
 * address of that read must both fit. The IDs in `outside` are refused always.
 */
export function requireRequest(request, scope) {
  const { method, url, params, data, fresh } = request;
  const { baseUrl, domain, root } = scope;
  const { users, units, schemas } = placesOf(baseUrl);
  const refuse = (reason) => {
    throw halt(`refused-${reason}`);
  };
  const is = (wanted, place) => method === wanted && url === place;

  if (method === 'GET') {
    if ([users, units, schemas].includes(url)) return;
    const key = decodeURIComponent(url.slice(users.length + 1));
    const isOutside = scope.outside.has(idDigest(key));
    const admitted =
      isTestAddress(key, domain) || (isId(key, USER_ID) && !isOutside);
    if (!admitted || url !== userUrl(baseUrl, key)) refuse('read');
  } else if (params !== undefined) refuse('parameter');
  else if (is('POST', users)) {
    if (!isPerson(data)) refuse('body');
    if (!isTestAddress(data.primaryEmail, domain)) refuse('address');
    if (levelBelow(root, data.orgUnitPath) === null) refuse('unit');
  } else if (is('POST', units)) {
    if (!holdsOnly(data, ['name', 'parentOrgUnitPath'])) refuse('body');
    const { name, parentOrgUnitPath: parent } = data;
    const level = levelBelow(root, parent);
    if (level === null || levelBelow(root, `${parent}/${name}`) !== level + 1)
      refuse('unit');
  } else if (is('POST', schemas)) {
    if (!isOwnCategory(data)) refuse('category');
  } else if (is('DELETE', `${schemas}/${CATEGORY}`)) {
    if (!isOwnCategory(fresh)) refuse('category');
  } else if (fresh && is('DELETE', userUrl(baseUrl, fresh.id))) {
    const refusal = deleteRefusal(fresh, scope);
    if (refusal !== null) refuse(refusal);
  } else if (fresh && is('DELETE', `${units}/${fresh.orgUnitId}`)) {
    const { orgUnitId: id, orgUnitPath } = fresh;
    if (!isId(id, UNIT_ID)) refuse('id');
    if (scope.outside.has(idDigest(id))) refuse('outside-id');
    if (!(levelBelow(root, orgUnitPath) >= 1)) refuse('unit');
  } else refuse('kind');
}

const limitations = [
  'The people, the units, and the category are made up. The evidence holds counts and times only.',
  'The script sends one request at a time. Its speed gives no limit of Google.',
  'A read of Google can show an old copy. The last look at the outside accounts leaves 65 seconds after the last write.',
  'A request without an answer counts in withoutAnswer. The script then reads whether Google stored the change.',
  'The seconds until the list shows all users start at the answer of the last create. One poll leaves each 10 seconds.',
  'The comparison leaves out the etag, the time of the last sign-in, and the photo link, because they change without an administrator.',
];

const orGone = (result) => isOk(result) || result.httpStatus === 404;

/** The JSON value of a file, or null when no file exists. */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The rename leaves a whole file when the process is killed. */
async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(`${path}.part`, path);
}

/** The digest of each resource by the digest of its ID. */
const digestsOf = (items, key) =>
  Object.fromEntries(
    items.map((item) => [idDigest(item[key]), fingerprint(item)]),
  );

/**
 * How many resources of each kind are new, gone, or changed. A kind that the first fingerprint
 * lacks differs in full, so an incomplete file never proves anything.
 */
const differencesOf = (before, after) =>
  Object.fromEntries(
    Object.entries(after).map(([kind, held]) => {
      const first = before?.[kind] ?? {};
      const ids = new Set([...Object.keys(first), ...Object.keys(held)]);
      return [kind, [...ids].filter((id) => first[id] !== held[id]).length];
    }),
  );

/**
 * Run one command. Then look at all outside the root once more, also after a stop.
 * The options replace the transport, the clock, the files, and the output in the unit test.
 */
export async function runScale(command, credential, options) {
  const { subject } = credential;
  const {
    root,
    limit = null,
    stopSignal,
    stepTimeoutMs = 25_000,
    baseUrl = DIRECTORY,
    clock = Date.now,
    random = Math.random,
    log = console.error,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    clientFor = (scope) => singleScopeClient(credential, scope),
    /** The first fingerprint of all outside the root. The ignored folder keeps it from Git. */
    baseline: baselinePath = 'dist/google-proof/scale-domain-outside.json',
  } = options;
  const startedAt = clock();
  const recordedAt = new Date(startedAt).toISOString();
  const output =
    options.output ??
    `deployment/evidence/scale-domain-seed-${recordedAt.slice(0, 10)}.json`;
  const places = placesOf(baseUrl);
  const domain = lower(options.domain);
  /** What the guard knows. `outside` holds the digest of each ID outside the root, and it only grows. */
  const scope = { baseUrl, domain, root, subject, outside: new Set() };

  const record = {
    command,
    // A killed process leaves this status in the file.
    status: 'unfinished',
    outcome: null,
    recordedAt,
    sourceRevision: revision(),
    nodeVersion: process.version,
    limit,
    counts: null,
    outside: null,
    requests: {},
    quotaWaitMs: 0,
    createUsersSeconds: null,
    untilListShowsAllSeconds: null,
    stoppedBy: null,
    durationMs: 0,
  };
  const earlier = (command === 'seed' && (await readJson(output))?.runs) || [];
  let baseline = null;
  let wrote = false;
  let finishing = false;
  const clients = {};
  const lastSent = {};

  /** Write the sanitized evidence of a seed. The other commands only print their record. */
  const save = async () => {
    record.durationMs = clock() - startedAt;
    const safe = sanitize(record, {
      subject,
      testUser: subject,
      clientId: credential.serviceAccount.client_id,
      user: null,
      unitPaths: [],
    });
    if (command === 'seed')
      await writeJson(output, {
        schemaVersion: 1,
        check: 'scale-domain-seed',
        customerId: CUSTOMER_PLACEHOLDER,
        subject: SUBJECT_PLACEHOLDER,
        clientId: CLIENT_ID_PLACEHOLDER,
        scopes: Object.values(SCOPES),
        command: usage.replace('Usage: ', ''),
        limitations,
        runs: [...earlier, safe],
      });
    return safe;
  };

  /** End the run and record the last answer. */
  const stop = (outcome, request, { httpStatus, errorReason }) => {
    record.stoppedBy = { request, httpStatus, errorReason };
    return halt(outcome);
  };

  /** The client of a collection. A token lasts one hour, so a long run takes a new one. */
  const clientOf = async (url) => {
    const name = Object.keys(places).find((key) => url.startsWith(places[key]));
    const held = clients[name];
    if (held && clock() - held.since < TOKEN_RENEWAL_MS) return held.client;
    const client = await within(clientFor(SCOPES[name]), stepTimeoutMs).catch(
      () => {
        throw halt(`client-${name}-refused`);
      },
    );
    clients[name] = { client, since: clock() };
    return client;
  };

  /**
   * One request, one at a time. A quota answer waits and repeats, and each try builds the request
   * again. A 412, and a 401 or a 403 without a quota reason, end the run. A request that builds as
   * null has nothing left to do.
   */
  const ask = async (kind, build) => {
    const tally = (record.requests[kind] ??= {
      sent: 0,
      accepted: 0,
      quotaAnswers: 0,
      withoutAnswer: 0,
    });
    let stalledAt = null;
    for (let attempts = 1; ; attempts += 1) {
      const turn = (lastSent[kind] ?? -Infinity) + (GAP_MS[kind] ?? 0);
      if (turn > clock()) await sleep(turn - clock());
      const request = await build();
      if (request === null) return null;
      const client = await clientOf(request.url);
      // Each request passes here right before it leaves. The last look goes on after a stop signal.
      if (!finishing && stopSignal?.aborted) throw stopSignal.reason;
      lastSent[kind] = clock();
      // The quota wait reads a header of the error. The error also holds the request with its
      // password, so it never leaves this function.
      let failure = null;
      // The guard decides before this client, so the record counts no request that it refused.
      const observed = {
        request: (sent) => {
          wrote ||= request.method !== 'GET';
          tally.sent += 1;
          return client.request(sent).catch((error) => {
            failure = error;
            throw error;
          });
        },
      };
      const answer = await send(
        observed,
        request,
        scope,
        stepTimeoutMs,
        requireRequest,
      );
      const { httpStatus, body } = answer;
      // A reason of Google can repeat a part of the request, so only a plain code goes on.
      const code = answer.errorReason ?? null;
      const isPlain = code === null || /^[A-Za-z_]{1,31}$/.test(code);
      const result = {
        httpStatus,
        body,
        errorReason: isPlain ? code : 'other',
      };
      if (isOk(result)) tally.accepted += 1;
      if (httpStatus === null) tally.withoutAnswer += 1;

      const { kind: answered } = classifyStatus(httpStatus ?? 0, {
        error: { status: result.errorReason },
      });
      if (answered !== 'quota') {
        // The app repeats a 403 `backendError`. This script stops at each 403 without a quota.
        if ([401, 403, 412].includes(httpStatus))
          throw stop(`http-${httpStatus}`, kind, result);
        return result;
      }
      tally.quotaAnswers += 1;
      const wait = quotaWaitAfter(
        failure,
        { stalledAt, attempts },
        { now: clock, random },
        QUOTA_WAIT,
      );
      if (wait === null) throw stop('quota-time-limit', kind, result);
      ({ stalledAt } = wait);
      record.quotaWaitMs += wait.delayMs;
      await sleep(wait.delayMs);
    }
  };

  /**
   * Send a request until an answer or a read proves it. A write without an answer can land, so
   * `landed` reads before the next try.
   */
  const repeat = async (
    kind,
    build,
    { done = isOk, landed = async () => false } = {},
  ) => {
    for (let tries = 1; ; tries += 1) {
      const result = await ask(kind, build);
      if (result === null || done(result) || (await landed())) return result;
      if (tries === TRIES)
        throw stop(`${kind.replace(' ', '-')}-failed`, kind, result);
      await sleep(backoffDelay(tries, BATCH_DEFAULTS, random));
    }
  };

  const read = (url, params, done) =>
    repeat('read', async () => ({ method: 'GET', url, params }), { done });
  /** The user of an ID or of a test address, or undefined. */
  const readUser = async (url) =>
    (await read(url, { projection: 'full' }, orGone)).body;
  const readUsers = async () => {
    const found = [];
    let pageToken;
    do {
      const { body } = await read(places.users, {
        customer: 'my_customer',
        projection: 'full',
        maxResults: 500,
        ...(pageToken ? { pageToken } : {}),
      });
      found.push(...(body?.users ?? []));
      pageToken = body?.nextPageToken;
    } while (pageToken);
    // A missing field proves nothing, so such a list protects nobody.
    const isWhole = (user) =>
      ['id', 'primaryEmail', 'orgUnitPath'].every(
        (name) => typeof user[name] === 'string',
      );
    if (!found.every(isWhole)) throw halt('user-list-incomplete');
    return found;
  };
  const readUnits = async () =>
    (await read(places.units, { type: 'all' })).body?.organizationUnits ?? [];
  const readCategories = async () =>
    (await read(places.schemas)).body?.schemas ?? [];

  const isInside = ({ orgUnitPath }) => levelBelow(root, orgUnitPath) !== null;
  const isBelow = ({ orgUnitPath }) => levelBelow(root, orgUnitPath) >= 1;
  const isRoot = ({ orgUnitPath }) => levelBelow(root, orgUnitPath) === 0;
  const isAt = (path) => (unit) => lower(unit.orgUnitPath) === lower(path);
  /** The name of a unit of the district without the root, or undefined. */
  const nameOf = ({ orgUnitPath }) =>
    unitsOf('').find((name) => isAt(`${root}${name}`)({ orgUnitPath }));

  /** The users inside the root. Another account there ends the run. */
  const ownUsers = (users) => {
    const inside = users.filter(isInside);
    if (inside.some((user) => strangerReason(user, scope) !== null))
      throw halt('root-holds-another-user');
    return inside;
  };
  /** The units below the root, each child before its parent. Another unit there ends the run. */
  const ownUnits = (units) => {
    const below = units.filter(isBelow);
    const isOwn = (unit) =>
      nameOf(unit) && !scope.outside.has(idDigest(unit.orgUnitId));
    if (!below.every(isOwn)) throw halt('root-holds-another-unit');
    const level = ({ orgUnitPath }) => levelBelow(root, orgUnitPath);
    return below.sort((left, right) => level(right) - level(left));
  };
  /** The category of this script. Another category with its name ends the run. */
  const ownCategories = (categories) => {
    const named = categories.filter(
      ({ schemaName }) => lower(schemaName) === lower(CATEGORY),
    );
    if (!named.every(isOwnCategory)) throw halt('category-differs');
    return named;
  };

  /** Read the domain, count inside the root, and compare all outside with the first fingerprint. */
  const look = async () => {
    const users = await readUsers();
    const units = await readUnits();
    const categories = await readCategories();
    const others = categories.filter(
      ({ schemaName }) => schemaName !== CATEGORY,
    );
    const outside = {
      users: digestsOf(
        users.filter((user) => !isInside(user)),
        'id',
      ),
      // The root itself also counts as outside, because no run changes it.
      units: digestsOf(
        units.filter((unit) => !isBelow(unit)),
        'orgUnitId',
      ),
      categories: digestsOf(others, 'schemaId'),
    };
    for (const held of [baseline?.outside, outside])
      for (const id of Object.keys({ ...held?.users, ...held?.units }))
        scope.outside.add(id);

    const inside = users.filter(isInside);
    const suspended = inside.filter((user) => user.suspended).length;
    const byUnit = {};
    for (const user of inside) {
      const name = nameOf(user) ?? 'another unit';
      byUnit[name] = (byUnit[name] ?? 0) + 1;
    }
    const holds = (user) => user.customSchemas?.[CATEGORY] !== undefined;
    record.counts = {
      users: inside.length,
      units: units.filter(isBelow).length,
      byUnit,
      byState: { active: inside.length - suspended, suspended },
      byCategory: { [CATEGORY]: inside.filter(holds).length },
    };
    record.outside = {
      users: users.length - inside.length,
      units: units.filter((unit) => !isInside(unit)).length,
      categories: others.length,
      // Without a first fingerprint both stay null, because nothing was compared.
      comparedWith: baseline && baseline.takenAt,
      differences: baseline && differencesOf(baseline.outside, outside),
    };
    return { users, units, categories, outside };
  };
  const requireSameOutside = () => {
    if (Object.values(record.outside.differences).some((count) => count > 0))
      throw halt('outside-differs');
  };

  /** The checks before the first write of a command. The command `verify` ends here. */
  const open = async () => {
    if (levelBelow(`/${ROOT_NAME}`, root) !== 0) throw halt('wrong-root');
    if (lower(subject).split('@')[1] !== domain) throw halt('wrong-domain');
    baseline = await readJson(baselinePath);
    const now = await look();
    if (now.units.filter(isRoot).length !== 1) throw halt('root-not-found');
    const others = now.users.filter((user) => !isInside(user));
    // The list of a wrong customer, and an incomplete list, do not show the subject.
    if (
      !others.some(({ primaryEmail }) => lower(primaryEmail) === lower(subject))
    )
      throw halt('subject-not-outside');
    const addresses = others.flatMap((user) => [
      user.primaryEmail,
      ...(user.aliases ?? []),
      ...(user.nonEditableAliases ?? []),
    ]);
    if (addresses.some((address) => isTestAddress(address, domain)))
      throw halt('test-address-outside-root');
    ownUsers(now.users);
    ownUnits(now.units);
    ownCategories(now.categories);
    if (baseline !== null) requireSameOutside();
    // A delete never leaves without the IDs from before the first write.
    else if (command !== 'seed') throw halt('no-baseline');
    else {
      baseline = { takenAt: recordedAt, outside: now.outside };
      await writeJson(baselinePath, baseline);
    }
    return now;
  };

  /**
   * Check at once, then after each pause, until the check holds. The limit starts after the first
   * check, because that one can create or delete all users.
   */
  const until = async (outcome, check) => {
    let since = null;
    while (!(await check())) {
      since ??= clock();
      if (clock() - since >= SHOWN_LIMIT_MS) throw halt(outcome);
      await sleep(POLL_MS);
    }
  };

  const createUnit = (path) => {
    const at = path.lastIndexOf('/');
    const data = {
      name: path.slice(at + 1),
      parentOrgUnitPath: path.slice(0, at),
    };
    return repeat(
      'create unit',
      async () => ({ method: 'POST', url: places.units, data }),
      { landed: async () => ownUnits(await readUnits()).some(isAt(path)) },
    );
  };

  /**
   * Create a user. Google keeps an address unique, so a repeated create never makes a second user.
   * The answer is false when Google refuses the address and no read shows a test user with it.
   */
  const createUser = async (person) => {
    // The password is random. It leaves in this one body, and nothing else holds it.
    const bodyWith = (password) => ({ ...person, password });
    const build = async () => ({
      method: 'POST',
      url: places.users,
      data: bodyWith(randomBytes(24).toString('base64url')),
    });
    const landed = async () => {
      const user = await readUser(userUrl(baseUrl, person.primaryEmail));
      // Google also answers a real account that holds this address as an alias.
      if (user && strangerReason(user, scope) !== null)
        throw halt('test-address-outside-root');
      return user !== undefined;
    };
    const done = (result) => isOk(result) || result.httpStatus === 409;
    const result = await repeat('create user', build, { done, landed });
    return isOk(result) || landed();
  };

  /** Create what is missing from the first `limit` people, their units, and the category. */
  const seed = async () => {
    const now = await open();
    const { orgUnitPath: top } = now.units.find(isRoot);
    const people = Array.from({ length: limit }, (_, index) =>
      personOf(index + 1, { domain, root: top }),
    );
    const isNeeded = (path) =>
      people.some((one) => `${one.orgUnitPath}/`.startsWith(`${path}/`));
    const needed = unitsOf(top).filter(isNeeded);
    const isPresent = (units) => (path) => units.some(isAt(path));

    const hasCategory = async () =>
      ownCategories(await readCategories()).length > 0;
    if (ownCategories(now.categories).length === 0) {
      // Google answers 412 for a category that exists, and a 412 ends the run. An old list can
      // hide a category of a stopped run or of a lost answer, so each create waits for the list.
      await repeat('create category', async () => {
        await sleep(SETTLE_MS);
        if (await hasCategory()) return null;
        return { method: 'POST', url: places.schemas, data: CATEGORY_BODY };
      });
      await until('category-not-shown', hasCategory);
    }
    for (const path of needed)
      if (!isPresent(now.units)(path)) await createUnit(path);
    await until('units-not-shown', async () =>
      needed.every(isPresent(ownUnits(await readUnits()))),
    );

    const addressesOf = (users) =>
      new Set(ownUsers(users).map((user) => lower(user.primaryEmail)));
    const present = addressesOf(now.users);
    let missing = people.filter((one) => !present.has(one.primaryEmail));
    let created = 0;
    const firstAt = clock();
    // Google can keep the address of a deleted user, so a refused address comes after all others.
    await until('address-in-use', async () => {
      const refused = [];
      for (const person of missing) {
        if (!(await createUser(person))) refused.push(person);
        else if ((created += 1) % 100 === 0) {
          log(`${created} users created`);
          await save();
        }
      }
      missing = refused;
      return missing.length === 0;
    });
    const lastAt = clock();
    await until('user-list-not-complete', async () => {
      const listed = addressesOf(await readUsers());
      return people.every((one) => listed.has(one.primaryEmail));
    });
    if (created === 0) return;
    record.createUsersSeconds = seconds(lastAt - firstAt);
    record.untilListShowsAllSeconds = seconds(clock() - lastAt);
  };

  /**
   * Delete all that `list` shows, but no more than `most`. Each try reads the resource again right
   * before the delete. The end waits until the list shows no deleted resource. Return whether the
   * list is then empty.
   */
  const clear = async (kind, list, urlOf, refresh, most = Infinity) => {
    const gone = new Set();
    let left = most;
    let isEmpty = false;
    await until(`${kind.replace(' ', '-')}-not-shown`, async () => {
      const items = await list();
      for (const item of items) {
        const url = urlOf(item);
        if (gone.has(url) || left === 0) continue;
        let isSent = false;
        const build = async () => {
          const fresh = await refresh(item, url);
          if (fresh === undefined) return null;
          isSent = true;
          return { method: 'DELETE', url, fresh };
        };
        await repeat(kind, build, { done: orGone });
        gone.add(url);
        if (isSent) left -= 1;
        if (isSent && kind === 'delete user' && gone.size % 100 === 0)
          log(`${gone.size} users deleted`);
      }
      isEmpty = items.length === 0;
      return !items.some((item) => gone.has(urlOf(item)));
    });
    return isEmpty;
  };

  const remove = async () => {
    await open();
    const isEmpty = await clear(
      'delete user',
      async () => ownUsers(await readUsers()),
      ({ id }) => userUrl(baseUrl, id),
      (user, url) => readUser(url),
      limit,
    );
    // The units and the category stay as long as they serve a test user.
    if (!isEmpty) return;
    await clear(
      'delete unit',
      async () => ownUnits(await readUnits()),
      ({ orgUnitId }) => `${places.units}/${orgUnitId}`,
      async ({ orgUnitId }) =>
        (await readUnits()).find((unit) => unit.orgUnitId === orgUnitId),
    );
    await clear(
      'delete category',
      async () => ownCategories(await readCategories()),
      () => `${places.schemas}/${CATEGORY}`,
      async () => ownCategories(await readCategories())[0],
    );
  };

  try {
    await { seed, verify: open, remove }[command]();
    record.outcome = 'completed';
  } catch (error) {
    record.outcome = failureCode(error);
  }
  if (wrote)
    try {
      finishing = true;
      // An unread domain proves nothing.
      record.outside.differences = null;
      await sleep(SETTLE_MS);
      await look();
      requireSameOutside();
    } catch (error) {
      if (record.outcome === 'completed') record.outcome = failureCode(error);
    }
  record.status = record.outcome === 'completed' ? 'passed' : 'failed';
  return await save();
}

/** The command line. The exit code is 0 only for a passed run. */
export async function main(args = process.argv.slice(2), options = {}) {
  const [command, keyPath, subject, clientId, domain, root, users] = args;
  const limit = Number(users);
  const isCount = Number.isInteger(limit) && limit >= 1 && limit <= MOST_USERS;
  const isWrite = ['seed', 'remove'].includes(command) && isCount;
  if (!root || !(isWrite || command === 'verify')) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const stopSignal = stopOnSignals();
  const serviceAccount = validateServiceAccount(
    JSON.parse(await readFile(keyPath, 'utf8')),
    clientId,
  );
  const result = await runScale(
    command,
    { subject, serviceAccount },
    { ...options, domain, root, stopSignal, limit },
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'passed') process.exitCode = 1;
}

await runScript(import.meta.url, undefined, main);
