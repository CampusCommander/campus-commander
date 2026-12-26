/**
 * Live read-only checks L4 and L5 of the Fleet Status user counts.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/fleet-status-users-live.mjs <key-file> <subject> <client-id> <customer-id>
 *
 * The check runs the built full user list of `GoogleUserReader.userPages`, tallies its pages in
 * memory, and applies the status precedence of the user count statement. L5 adds the raw admin
 * flag forms, the role counts of Decision 5, the two admin counts of Decision 1, and the equality
 * of each admin link. It sends one `users.list` GET per page with the one user read scope, and
 * refuses every other request before the send. It writes sanitized evidence under
 * deployment/evidence/ and holds no user value in the file.
 */
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { OAuth2Client } from 'google-auth-library';
import {
  GOOGLE_CAPABILITIES,
  userDrillThroughSchema,
  userFleetStatusLink,
  userFleetStatusSchema,
} from '@campus/application-contracts';
import {
  GoogleUserReader,
  validateServiceAccount,
} from '@campus/google-connection';
import { userFleetOrgUnits } from '../../api/src/app/users/user-fleet-status.ts';
import { readRequest } from './user-account-live.mjs';
import { sentRequest } from './user-signout-live.mjs';

export const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/fleet-status-users-live.mjs <key-file> <subject> <client-id> <customer-id>';

/** The one call of this check (design section 6). A different URL or method never leaves. */
const listUrl = 'https://admin.googleapis.com/admin/directory/v1/users';
/** The query names that `GoogleUserReader.userPages` sends (`users.ts` userLoader). */
const listQueryNames = new Set([
  'customer',
  'projection',
  'maxResults',
  'fields',
  'pageToken',
]);
/** The recorded answers bound the whole run, as gap 5 holds. */
const runLimitMilliseconds = 10 * 60_000;

/** The sanitized values of the evidence. No tenant value lives in this file. */
export const CUSTOMER_PLACEHOLDER = 'C0123456';
export const SUBJECT_PLACEHOLDER = 'admin@example.org';
export const DOMAIN_PLACEHOLDER = 'example.org';
export const CLIENT_ID_PLACEHOLDER = '123456789012345678901';

/**
 * The status precedence of `api/src/app/users/user-query.ts`: Archived over Suspended over Active.
 * The unit test pins this text to the count statement and to the grid count.
 */
export const STATUS_CASE =
  "CASE WHEN u.archived THEN 'archived' WHEN u.suspended THEN 'suspended' ELSE 'active' END";

/**
 * The role precedence of Decision 5 and of `api/src/app/users/user-query.ts`: a user with both
 * flags reads `super`. The unit test pins this text to the count statement and to the grid count.
 */
export const ADMIN_ROLE_CASE =
  "CASE WHEN u.is_admin THEN 'super' WHEN u.is_delegated_admin THEN 'delegated' ELSE 'none' END";

/** The 2-step expression of Decision 1 and of `api/src/app/users/user-query.ts`. */
export const TWO_STEP_CASE =
  "CASE WHEN u.two_step_enrolled THEN 'enrolled' ELSE 'not-enrolled' END";

/** A request outside the one allowed list call. The send never runs. */
export class RequestRefused extends Error {
  constructor() {
    super('request-refused');
    this.name = 'RequestRefused';
    this.code = 'request-refused';
  }
}

function requestUrl(options) {
  return typeof options?.url === 'string' ? options.url : '';
}

function requestMethod(options) {
  if (options?.method === undefined) return 'GET';
  return options.method === 'GET' ? 'GET' : '';
}

function queryNamesOf(url, params) {
  const names = [...url.searchParams.keys()];
  if (params === undefined) return names;
  if (params === null || typeof params !== 'object' || Array.isArray(params))
    return null;
  return [...names, ...Object.keys(params)];
}

/** True only for a GET of the one list URL with the list query names alone. */
export function listRequestAllowed(options) {
  try {
    const url = new URL(requestUrl(options));
    const names = queryNamesOf(url, options?.params);
    return (
      requestMethod(options) === 'GET' &&
      url.origin === 'https://admin.googleapis.com' &&
      url.pathname === '/admin/directory/v1/users' &&
      names !== null &&
      names.every((name) => listQueryNames.has(name))
    );
  } catch {
    return false;
  }
}

/** The three list parameters that the evidence records. No customer and no page token. */
function listParameters(params) {
  return {
    projection: params?.projection ?? null,
    maxResults: params?.maxResults ?? null,
    fields: params?.fields ?? null,
  };
}

/**
 * Refuse every request outside the one list call, and record the answer of each list request.
 * The wrapper reads the three allowed parameters before the send, so a failed first request
 * keeps them. It passes an answer through unchanged and rethrows every error unchanged. A retry
 * is one more record, so `requests` counts every attempt.
 */
export function observeReaderRequests() {
  const records = [];
  const answers = [];
  const original = OAuth2Client.prototype.request;
  OAuth2Client.prototype.request = async function (options) {
    let read;
    try {
      read = readRequest(options);
    } catch {
      throw new RequestRefused();
    }
    // The outer request must be the direct list GET itself, and the model must read it so.
    if (!listRequestAllowed(read) || !listRequestAllowed(sentRequest(read)))
      throw new RequestRefused();
    // The client writes its headers into the options, so it gets an open object of its own. Each
    // value in it is the frozen one that the guard read.
    const sent = { ...read };
    const record = {
      status: null,
      params: listParameters(sent.params),
    };
    records.push(record);
    try {
      const response = await original.call(this, sent);
      record.status = Number.isInteger(response?.status)
        ? response.status
        : null;
      answers.push(response?.data);
      return response;
    } catch (error) {
      record.status = Number.isInteger(error?.response?.status)
        ? error.response.status
        : null;
      throw error;
    }
  };
  return {
    records,
    answers,
    stop() {
      OAuth2Client.prototype.request = original;
    },
  };
}

/** The status of one user, by the built precedence. */
export function statusOf(user) {
  if (user.archived) return 'archived';
  if (user.suspended) return 'suspended';
  return 'active';
}

/** The role of one mapped user by Decision 5: a user with both flags reads `super`. */
export function adminRoleOf(user) {
  if (user.isAdmin) return 'super';
  if (user.isDelegatedAdmin) return 'delegated';
  return 'none';
}

/** The 2-step value of one mapped user, as the built `twoStep` expression reads it. */
export function twoStepOf(user) {
  return user.twoStepEnrolled ? 'enrolled' : 'not-enrolled';
}

/** The mask finding of Decision 6: both admin flag names in the observed list fields. */
function adminMaskFinding(fields) {
  if (typeof fields !== 'string') return 'unknown';
  return fields.includes('isAdmin') && fields.includes('isDelegatedAdmin')
    ? 'flags-in-mask'
    : 'flags-missing';
}

/** True when the entry holds one supported field and the `is` operator. */
function supportedEntry(entry) {
  return (
    entry?.operator === 'is' &&
    (entry.field === 'status' ||
      entry.field === 'adminRole' ||
      entry.field === 'twoStep')
  );
}

/** True when one drill-through entry selects the user. A null answer is an unsupported entry. */
function matchesEntry(user, entry) {
  if (!supportedEntry(entry)) return null;
  if (entry.field === 'status') return entry.values.includes(statusOf(user));
  if (entry.field === 'adminRole')
    return entry.values.includes(adminRoleOf(user));
  if (entry.field === 'twoStep') return entry.values.includes(twoStepOf(user));
  return null;
}

/**
 * The distinct users that match every entry of a drill-through link.
 * Every entry is validated before any user is counted, so an empty user list or an earlier
 * nonmatch cannot skip the refusal. A null entry list, or one unsupported field or operator,
 * answers null, so the equality fails.
 */
export function selectedByEntries(users, entries) {
  if (!Array.isArray(entries)) return null;
  if (!entries.every(supportedEntry)) return null;
  let selected = 0;
  for (const user of users) {
    let matches = true;
    for (const entry of entries) {
      const result = matchesEntry(user, entry);
      if (result === null) return null;
      if (!result) {
        matches = false;
        break;
      }
    }
    if (matches) selected += 1;
  }
  return selected;
}

/** The two counts and the boolean of one link equality. A null selection never equals a count. */
export function equalityOf(count, selected) {
  return { count, selected, equal: selected !== null && selected === count };
}

/** The parsed entries of one user count link. A copy with a count of 1 keeps a zero count linked. */
function linkEntries(answer, key) {
  if (!answer.users) return null;
  const copy = {
    ...answer,
    users: { ...answer.users, [key]: Math.max(1, answer.users[key]) },
  };
  const link = userFleetStatusLink(copy, { section: 'users', key });
  if (!link) return null;
  try {
    const filters = new URL(link, 'https://example.invalid').searchParams.get(
      'filters',
    );
    if (filters === null) return null;
    return userDrillThroughSchema.parse(JSON.parse(filters));
  } catch {
    return null;
  }
}

/** The two counts and the boolean of one link equality. The entries never leave memory. */
function linkEquality(answer, key, users) {
  const selected = selectedByEntries(users, linkEntries(answer, key));
  const count = answer.users?.[key] ?? 0;
  return equalityOf(count, selected);
}

/** Count the raw form of one optional boolean: true, false, or missing. */
function flagCounts(values) {
  const counts = { true: 0, false: 0, missing: 0 };
  for (const value of values) {
    if (value === true) counts.true += 1;
    else if (value === false) counts.false += 1;
    else counts.missing += 1;
  }
  return counts;
}

/**
 * Tally the pages of one full user list.
 * `pages` holds one entry per page: `raw` is the parsed list body that the transport answered, and
 * `observations` are the mapped users of that same page. A user ID that two pages hold stays one
 * distinct user, and the later page wins, as the upsert of a later page does.
 */
export function summarize(pages, customerId, listMask = null) {
  const rawUsers = pages.flatMap((page) => page.raw?.users ?? []);
  const byId = new Map();
  let duplicateIds = 0;
  for (const page of pages)
    for (const observation of page.observations) {
      if (byId.has(observation.userId)) duplicateIds += 1;
      byId.set(observation.userId, observation);
    }
  const statuses = { active: 0, suspended: 0, archived: 0 };
  const roles = { super: 0, delegated: 0, none: 0 };
  let archivedAndSuspended = 0;
  let bothAdminFlags = 0;
  // The admin counts of Decision 1: active users only, and either flag counts once.
  let admins = 0;
  let adminsWithoutTwoStep = 0;
  const groups = new Map();
  for (const user of byId.values()) {
    const status = statusOf(user);
    const role = adminRoleOf(user);
    statuses[status] += 1;
    roles[role] += 1;
    if (user.archived && user.suspended) archivedAndSuspended += 1;
    if (user.isAdmin && user.isDelegatedAdmin) bothAdminFlags += 1;
    if (status === 'active' && role !== 'none') {
      admins += 1;
      if (!user.twoStepEnrolled) adminsWithoutTwoStep += 1;
    }
    const group = groups.get(user.orgUnitPath) ?? {
      path: user.orgUnitPath,
      ownUsers: 0,
      suspended: 0,
    };
    group.ownUsers += 1;
    if (status === 'suspended') group.suspended += 1;
    groups.set(user.orgUnitPath, group);
  }
  const tree = userFleetOrgUnits(
    [...groups.values()].map(({ path, ownUsers }) => ({ path, ownUsers })),
  );
  const usersTotal = [...groups.values()].reduce(
    (total, group) => total + group.ownUsers,
    0,
  );
  const suspendedTotal = [...groups.values()].reduce(
    (total, group) => total + group.suspended,
    0,
  );
  const root = tree.rows.find((row) => row.path === '/');
  const counts = {
    pages: pages.length,
    listed: rawUsers.length,
    distinct: byId.size,
    duplicateIds,
    statuses,
    roles,
    bothAdminFlags,
    archivedAndSuspended,
    admins,
    adminsWithoutTwoStep,
    rawSuspended: flagCounts(rawUsers.map((user) => user.suspended)),
    rawArchived: flagCounts(rawUsers.map((user) => user.archived)),
    rawIsAdmin: flagCounts(rawUsers.map((user) => user.isAdmin)),
    rawIsDelegatedAdmin: flagCounts(
      rawUsers.map((user) => user.isDelegatedAdmin),
    ),
    rawIsEnrolledIn2Sv: flagCounts(
      rawUsers.map((user) => user.isEnrolledIn2Sv),
    ),
    treeRows: tree.rows.length,
    treeTruncated: tree.truncated,
    rootTotal: root?.totalUsers ?? 0,
    total: usersTotal,
    suspendedSum: suspendedTotal,
  };
  const equalities = {
    total: {
      total: usersTotal,
      distinct: byId.size,
      equal: usersTotal === byId.size,
    },
    suspended: {
      suspendedSum: suspendedTotal,
      statusCount: statuses.suspended,
      equal: suspendedTotal === statuses.suspended,
    },
    statusSum: {
      active: statuses.active,
      suspended: statuses.suspended,
      archived: statuses.archived,
      total: byId.size,
      equal:
        statuses.active + statuses.suspended + statuses.archived === byId.size,
    },
    root: {
      rootTotal: counts.rootTotal,
      total: usersTotal,
      equal: counts.rootTotal === usersTotal,
    },
  };
  // The answer that the API builds, with the counts of this run. It stays in memory.
  const answer = userFleetStatusSchema.parse({
    sync: {
      customerId,
      generation: 1,
      status: 'ready',
      observedAt: null,
      userCount: byId.size,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: new Date().toISOString(),
    users: {
      total: usersTotal,
      active: statuses.active,
      suspended: suspendedTotal,
      archived: statuses.archived,
      admins,
      adminsWithoutTwoStep,
    },
    orgUnits: tree,
  });
  const distinctUsers = [...byId.values()];
  // The link equality of each admin count, over the users in memory.
  equalities.admins = linkEquality(answer, 'admins', distinctUsers);
  equalities.adminsWithoutTwoStep = linkEquality(
    answer,
    'adminsWithoutTwoStep',
    distinctUsers,
  );
  const findings = {
    l4Total:
      byId.size === 0
        ? 'no-users'
        : equalities.total.equal
          ? 'equal'
          : 'not-equal',
    l4Suspended:
      byId.size === 0
        ? 'no-users'
        : equalities.suspended.equal
          ? 'equal'
          : 'not-equal',
    statusForms:
      counts.rawSuspended.missing > 0 || counts.rawArchived.missing > 0
        ? 'missing-flags-seen'
        : 'every-flag-present',
    adminMask: adminMaskFinding(listMask),
    adminFlagForms:
      counts.rawIsAdmin.missing > 0 || counts.rawIsDelegatedAdmin.missing > 0
        ? 'missing-flags-seen'
        : 'every-flag-present',
    l5Admins:
      byId.size === 0
        ? 'no-users'
        : equalities.admins.equal
          ? 'equal'
          : 'not-equal',
    l5AdminsWithoutTwoStep:
      byId.size === 0
        ? 'no-users'
        : equalities.adminsWithoutTwoStep.equal
          ? 'equal'
          : 'not-equal',
    adminsAtLeastOne: admins >= 1 ? 'yes' : 'no',
  };
  return {
    counts,
    equalities,
    findings,
    tree,
  };
}

/**
 * Every value of one run that the evidence must never hold, with the field that holds it.
 * The kind names the field, so a hit reports where it came from and never the value.
 */
export function userIdentifiers(observations) {
  const entries = [];
  for (const user of observations) {
    entries.push(
      { kind: 'user-id', value: user.userId },
      { kind: 'primary-email', value: user.primaryEmail },
      { kind: 'given-name', value: user.givenName },
      { kind: 'family-name', value: user.familyName },
      { kind: 'full-name', value: user.fullName },
      { kind: 'department', value: user.department },
      { kind: 'title', value: user.title },
      ...user.aliases.map((alias) => ({ kind: 'alias', value: alias })),
    );
    if (user.orgUnitPath !== '/')
      entries.push({ kind: 'org-unit-path', value: user.orgUnitPath });
  }
  return entries.filter(
    (entry) => typeof entry.value === 'string' && entry.value.length >= 4,
  );
}

/** The identifier list of the leak guard. A value shorter than 4 characters is skipped. */
export function identifierEntries(identifiers) {
  return [
    { kind: 'customer-id', value: identifiers.customerId },
    { kind: 'subject', value: identifiers.subject },
    { kind: 'subject-domain', value: identifiers.subjectDomain },
    { kind: 'client-id', value: identifiers.clientId },
    ...(identifiers.users ?? []),
    ...(identifiers.extra ?? []).map((value) => ({
      kind: 'extra',
      value,
    })),
  ].filter(
    (entry) => typeof entry.value === 'string' && entry.value.length >= 4,
  );
}

/** The values of the identifier list. */
export function identifiersOf(identifiers) {
  return identifierEntries(identifiers).map((entry) => entry.value);
}

/** Replace every tenant value of the run with an example value. */
export function sanitizeEvidence(evidence, identifiers) {
  const pairs = [
    [identifiers.subject, SUBJECT_PLACEHOLDER],
    [identifiers.subjectDomain, DOMAIN_PLACEHOLDER],
    [identifiers.customerId, CUSTOMER_PLACEHOLDER],
    [identifiers.clientId, CLIENT_ID_PLACEHOLDER],
  ]
    .filter(([from]) => typeof from === 'string' && from.length > 0)
    .sort(([left], [right]) => right.length - left.length);
  const replace = (text) =>
    pairs.reduce((result, [from, to]) => result.split(from).join(to), text);
  const walk = (value) => {
    if (typeof value === 'string') return replace(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, walk(entry)]),
      );
    return value;
  };
  return walk(evidence);
}

/**
 * Every occurrence of the text in the evidence: a key name, a string value, or a serialized
 * scalar value. A number, a boolean, and null compare by their JSON text, so a count of 1000
 * answers the identifier `1000`. Each occurrence names whether a key or a string value holds it.
 */
function evidenceOccurrences(value, needle, path = '', found = []) {
  if (typeof value === 'string') {
    if (value.includes(needle)) found.push({ path, key: false, string: true });
    return found;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    if (String(value).includes(needle))
      found.push({ path, key: false, string: false });
    return found;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      evidenceOccurrences(entry, needle, `${path}[${index}]`, found),
    );
    return found;
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const next = path === '' ? key : `${path}.${key}`;
      if (key.includes(needle))
        found.push({ path: next, key: true, string: false });
      evidenceOccurrences(entry, needle, next, found);
    }
    return found;
  }
  return found;
}

/**
 * The three fixed strings that this card mandates in the evidence: the scope URL, the command,
 * and the list mask. A hit inside them alone is a word of a built constant, not a value of a data
 * field, so the guard skips it (eng-lead ruling, 2026-12-05).
 */
export const MANDATED_TEXT_PATHS = Object.freeze([
  'scope',
  'command',
  'listParameters.fields',
]);

const mandatedTextPaths = new Set(MANDATED_TEXT_PATHS);

/**
 * The identifier entries that survive in the serialized evidence.
 * A hit refuses the write unless every occurrence of the value sits inside the string value of
 * one of the three fixed strings of the card. A key name, a count, a status, a path, and every
 * other field still refuses the write. The first path outside the three names the hit.
 */
export function leakingEntries(evidence, identifiers) {
  return identifierEntries(identifiers).flatMap((entry) => {
    const occurrence = evidenceOccurrences(evidence, entry.value).find(
      (candidate) =>
        candidate.key ||
        !candidate.string ||
        !mandatedTextPaths.has(candidate.path),
    );
    return occurrence === undefined
      ? []
      : [{ ...entry, path: occurrence.path }];
  });
}

/** The guard report: the kind and the evidence path of each hit, never the value. */
export function leakReport(evidence, identifiers) {
  return leakingEntries(evidence, identifiers).map(({ kind, path }) => ({
    kind,
    path,
  }));
}

/** Every identifier value that survives in the serialized evidence. An empty list clears the write. */
export function leakingIdentifiers(evidence, identifiers) {
  return leakingEntries(evidence, identifiers).map((entry) => entry.value);
}

function failureCode(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string')
    return error.code;
  if (error instanceof Error) return error.name;
  return 'unknown';
}

/** The issue paths and codes of a schema failure. It records no value. */
function failureIssues(error) {
  if (!Array.isArray(error?.issues)) return null;
  return error.issues.map((issue) => ({
    path: Array.isArray(issue?.path) ? issue.path.join('.') : '',
    code: typeof issue?.code === 'string' ? issue.code : 'unknown',
  }));
}

/**
 * Keep the issue paths and codes of a page schema failure.
 * The built pager classifies a parsing error before the caller sees it (`users.ts:336-338`), so
 * the one point that still holds the issues is the page load that parses the answer. The wrapper
 * reads them there, records paths and codes only, and rethrows the error unchanged.
 * It returns the function that restores the reader.
 */
function capturePageIssues(reader, issues) {
  const pages = reader.pages;
  const owned = Object.hasOwn(reader, 'pages');
  reader.pages = function (...args) {
    const load = args[4];
    args[4] = async (...loadArgs) => {
      try {
        return await load(...loadArgs);
      } catch (error) {
        const found = failureIssues(error);
        if (found) issues.push(...found);
        throw error;
      }
    };
    return pages.apply(this, args);
  };
  return () => {
    if (owned) reader.pages = pages;
    else delete reader.pages;
  };
}

function gitValue(argumentsList) {
  try {
    return execFileSync('git', argumentsList, { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** The commit of the script at the run. */
export function revision() {
  return gitValue(['rev-parse', 'HEAD']);
}

/** Whether the worktree held a change at the run. */
export function sourceDirty() {
  const status = gitValue(['status', '--porcelain']);
  return status === null ? null : status.length > 0;
}

/** The scope of the capability that the list call carries. */
export function userScope() {
  const capability = GOOGLE_CAPABILITIES.find(
    (item) => item.id === 'user-inventory',
  );
  if (!capability) throw new Error('The user inventory capability is missing.');
  return capability.scope;
}

/** The evidence file of a run, named by the UTC date of the run. */
export function evidencePath(recordedAt) {
  return `deployment/evidence/fleet-status-l5-${recordedAt.slice(0, 10)}.json`;
}

/**
 * Run the built full user list, tally its pages, and write the evidence.
 * `options.reader` and `options.output` exist for the regression test. A live run uses both
 * defaults. A leak writes no file, and `leaked` names the hit.
 */
export async function runCheck(credential, customerId, options = {}) {
  const reader = options.reader ?? new GoogleUserReader();
  const signal = options.signal ?? AbortSignal.timeout(runLimitMilliseconds);
  const recordedAt = new Date().toISOString();
  const output = options.output ?? evidencePath(recordedAt);
  const started = Date.now();
  const observer = observeReaderRequests();
  const issues = [];
  const restoreReader = capturePageIssues(reader, issues);
  const pages = [];
  let failure = null;
  try {
    for await (const observations of reader.userPages(
      credential,
      customerId,
      signal,
    ))
      pages.push({ raw: observer.answers.at(-1) ?? {}, observations });
  } catch (error) {
    const found = failureIssues(error) ?? issues;
    failure = {
      code: failureCode(error),
      page: pages.length + 1,
      ...(found.length > 0 ? { issues: found } : {}),
    };
  } finally {
    restoreReader();
    observer.stop();
  }
  const durationMs = Date.now() - started;
  const summary = summarize(
    pages,
    customerId,
    observer.records[0]?.params.fields ?? null,
  );
  const evidence = {
    schemaVersion: 1,
    check: 'fleet-status-l5',
    status: failure ? 'failed' : 'passed',
    recordedAt,
    durationMs,
    sourceRevision: revision(),
    sourceDirty: sourceDirty(),
    nodeVersion: process.version,
    scope: userScope(),
    command: usage.replace('Usage: ', ''),
    // The first observed list request, so a failed first answer keeps its parameters.
    listParameters: observer.records[0]?.params ?? {
      projection: null,
      maxResults: null,
      fields: null,
    },
    counts: {
      ...summary.counts,
      requests: observer.records.length,
    },
    http: { statuses: observer.records.map((record) => record.status) },
    equalities: summary.equalities,
    // A failed list answers no finding, so the evidence never claims `no-users` for it.
    findings: failure
      ? Object.fromEntries(
          Object.keys(summary.findings).map((key) => [key, 'unknown']),
        )
      : summary.findings,
    failure,
  };
  const identifiers = {
    customerId,
    subject: credential.subject,
    subjectDomain: String(credential.subject ?? '').split('@')[1] ?? '',
    clientId: credential.serviceAccount?.client_id ?? '',
    users: userIdentifiers(pages.flatMap((page) => page.observations)),
    extra: options.extraIdentifiers ?? [],
  };
  const sanitized = sanitizeEvidence(evidence, identifiers);
  const leaked = leakingIdentifiers(sanitized, identifiers);
  const report = leakReport(sanitized, identifiers);
  if (leaked.length === 0)
    await writeFile(output, `${JSON.stringify(sanitized, null, 2)}\n`);
  return { evidence: sanitized, leaked, report, output };
}

async function main() {
  const [keyPath, subject, clientId, customerId] = process.argv.slice(2);
  if (!keyPath || !subject || !clientId || !customerId) {
    console.error(usage);
    process.exit(2);
  }
  const credential = {
    subject,
    serviceAccount: validateServiceAccount(
      JSON.parse(await readFile(keyPath, 'utf8')),
      clientId,
    ),
  };
  const result = await runCheck(credential, customerId);
  const { evidence } = result;
  console.log(
    JSON.stringify(
      {
        status: evidence.status,
        findings: evidence.findings,
        equalities: evidence.equalities,
        counts: evidence.counts,
        failure: evidence.failure,
      },
      null,
      2,
    ),
  );
  if (result.leaked.length > 0) {
    const hits = result.report
      .map((entry) => `${entry.kind} at ${entry.path}`)
      .join(', ');
    console.error(
      `The leak guard refused the write. ${result.report.length} identifier or identifiers survived: ${hits}. No evidence file was written.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Evidence written to ${result.output}`);
  if (evidence.status === 'failed') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
