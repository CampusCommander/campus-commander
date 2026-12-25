/**
 * A fake domain for scale-domain.mjs. Around the test root it holds 12 accounts, 209 units, and two
 * categories that no request may change. It finds a user by the ID, the address, and each alias, as
 * Google does. The transport, the clock, and the faults are those of `user-account-fixture.mjs`.
 */
import { clone, createDirectory, httpError } from './user-account-fixture.mjs';

export const DOMAIN = 'district.example.org';
export const ROOT = '/campus-commander-root';
export const SUBJECT = `real-owner@${DOMAIN}`;

const lower = (value) => String(value).toLowerCase();
const NEAR = `${ROOT}-2`;
const REAL_PATHS = [
  '/Real Staff',
  '/Real Staff/Real Library',
  NEAR,
  `${NEAR}/CC School 1`,
  '/Real 100% Unit',
];
const count = (length, make) =>
  Array.from({ length }, (_, index) => make(index + 1));

const realUnit = (orgUnitPath, number) => ({
  orgUnitId: `id:real-${number}`,
  etag: `real-etag-${number}`,
  name: orgUnitPath.split('/').at(-1),
  orgUnitPath,
  parentOrgUnitPath: orgUnitPath.split('/').slice(0, -1).join('/') || '/',
});
const realUser = (number) => ({
  id: `real-${number}`,
  etag: `real-etag-${number}`,
  primaryEmail: number === 1 ? SUBJECT : `real-${number}@${DOMAIN}`,
  // Google leaves out the aliases of a user that has none (check L4).
  aliases: number === 7 ? undefined : [`real-alias-${number}@${DOMAIN}`],
  name: { givenName: 'Realname', familyName: `Realperson ${number}` },
  recoveryPhone: null,
  isAdmin: number === 1,
  isDelegatedAdmin: false,
  suspended: number === 4,
  archived: false,
  lastLoginTime: '1970-01-01T00:00:00.000Z',
  orgUnitPath: ['/', ...REAL_PATHS][number % 6],
  customSchemas: { RealCategory: { RealField: `real value ${number}` } },
});
const realCategory = (schemaName, number) => ({
  schemaId: `real-schema-${number}`,
  etag: `real-etag-${number}`,
  schemaName,
  fields: [{ fieldName: 'RealField', fieldType: 'STRING' }],
});

/** The keys that find an entry of each kind. */
const KEYS = {
  users: ({ id, primaryEmail, aliases = [] }) => [id, primaryEmail, ...aliases],
  orgunits: ({ orgUnitId, orgUnitPath }) => [orgUnitId, orgUnitPath],
  schemas: ({ schemaId, schemaName }) => [schemaId, schemaName],
};

/**
 * The options are those of `createDirectory`. `listLagMs` delays the user list, `unitLagMs` delays
 * the unit list and the category list, and `readLagMs` delays the read of one user. The address of a
 * deleted user stays taken for `addressHoldMs`. `categories` names the present categories. A test can
 * change the options between two runs.
 */
export function createDomain(options = {}) {
  /** An entry shows from `from` until `until`. A change ends one entry and starts the next one. */
  const world = { users: [], orgunits: [], schemas: [] };
  const index = new Map();
  let made = 0;
  const add = (kind, item, from = -Infinity) => {
    const entry = { item, from, until: Infinity };
    world[kind].push(entry);
    for (const key of KEYS[kind](item).map((key) => `${kind} ${lower(key)}`))
      index.set(key, [...(index.get(key) ?? []), entry]);
  };
  const shows = (at) => (entry) => entry.from <= at && at < entry.until;
  const find = (kind, key, at) =>
    index.get(`${kind} ${lower(key)}`)?.find(shows(at));
  const list = (kind, at) =>
    world[kind].filter(shows(at)).map(({ item }) => item);

  count(12, realUser).forEach((user) => add('users', user));
  [
    ...REAL_PATHS,
    ...count(209 - REAL_PATHS.length, (number) => `/Real Unit ${number}`),
  ].forEach((path, number) => add('orgunits', realUnit(path, number + 1)));
  (options.categories ?? ['RealCategory', 'RealOther']).forEach(
    (name, number) => add('schemas', realCategory(name, number + 1)),
  );
  add('orgunits', { ...realUnit(ROOT, 0), orgUnitId: 'id:test-root' });

  /** The kind and the decoded key of a path, as Google reads it. */
  const routeOf = (path) => {
    const [, kind, rest] =
      /\/v1\/(?:customer\/my_customer\/)?(users|orgunits|schemas)(?:\/(.+))?$/.exec(
        path,
      ) ?? [];
    const key = rest?.split('/').map(decodeURIComponent).join('/');
    // Google finds a unit by its ID, or by its path without the first slash.
    const isPath = kind === 'orgunits' && key && !key.startsWith('id:');
    return { kind, key: isPath ? `/${key}` : key };
  };

  const insert = (kind, data, at) => {
    if (kind === 'users') {
      const { password, ...person } = data;
      if (String(password).length < 8) throw httpError(400, 'invalid');
      const holders = index.get(`users ${lower(data.primaryEmail)}`) ?? [];
      const hold = options.addressHoldMs ?? 0;
      if (holders.some(({ until }) => at < until + hold))
        throw httpError(409, 'duplicate');
      if (!find('orgunits', data.orgUnitPath, at))
        throw httpError(400, 'invalid');
      for (const name of Object.keys(data.customSchemas ?? {}))
        if (!find('schemas', name, at)) throw httpError(400, 'invalid');
      const flags = {
        isAdmin: false,
        isDelegatedAdmin: false,
        archived: false,
      };
      return {
        id: `test-${(made += 1)}`,
        etag: `etag-${made}`,
        ...person,
        ...flags,
      };
    }
    if (kind === 'orgunits') {
      const { name, parentOrgUnitPath: parent } = data;
      const orgUnitPath = `${parent}/${name}`;
      if (find(kind, orgUnitPath, at)) throw httpError(400, 'invalid');
      if (!find(kind, parent, at)) throw httpError(400, 'invalid');
      return { orgUnitId: `id:test-${(made += 1)}`, orgUnitPath, ...data };
    }
    // The live check L2 got this answer for a name in use (2026-11-17).
    if (find(kind, data.schemaName, at))
      throw httpError(412, 'conditionNotMet');
    return { schemaId: `test-schema-${(made += 1)}`, ...data };
  };

  const model = (clock) => ({
    apply: ({ method, path, data }, fault, delay = 0) => {
      const at = clock() + delay;
      const { kind, key } = routeOf(path);
      if (method === 'POST' && kind && !key) {
        const item = insert(kind, data, at);
        if (fault !== 'ignored') add(kind, item, at);
        return { status: 200, data: clone(item) };
      }
      if (method !== 'DELETE' || !key) throw httpError(405, 'unsupported');
      const entry = find(kind, key, at);
      if (!entry) throw httpError(404, 'notFound');
      const inUnit = (path) =>
        lower(path).startsWith(lower(`${entry.item.orgUnitPath}/`));
      if (
        kind === 'orgunits' &&
        (list('users', at).some((user) => inUnit(`${user.orgUnitPath}/`)) ||
          list('orgunits', at).some((unit) => inUnit(unit.orgUnitPath)))
      )
        throw httpError(412, 'conditionNotMet');
      entry.until = at;
      return { status: 204, data: undefined };
    },
    read: ({ path, params }) => {
      const { kind, key } = routeOf(path);
      // Google leaves out the custom values without this parameter, and an empty list always.
      const shown = ({ customSchemas, ...user }) =>
        params.projection === 'full' ? { ...user, customSchemas } : user;
      const listed = (items) => (items.length ? items : undefined);
      if (key) {
        const entry = find(kind, key, clock() - (options.readLagMs ?? 0));
        if (!entry) throw httpError(404, 'notFound');
        return shown(options.view?.(entry.item, clock()) ?? entry.item);
      }
      if (kind !== 'users') {
        const items = list(kind, clock() - (options.unitLagMs ?? 0));
        if (kind === 'schemas') return { schemas: listed(items) };
        // Without `type=all`, Google lists the first level only.
        const isFirst = ({ orgUnitPath }) => orgUnitPath.lastIndexOf('/') === 0;
        const units = params.type === 'all' ? items : items.filter(isFirst);
        return { organizationUnits: listed(units) };
      }
      if (params.customer !== 'my_customer' || params.maxResults > 500)
        throw httpError(400, 'invalid');
      // The list leaves out a flag, because the app expects that Google can do so.
      const all = list(kind, clock() - (options.listLagMs ?? 0))
        .map((user) => ({ ...shown(user), archived: undefined }))
        .sort((left, right) =>
          left.primaryEmail < right.primaryEmail ? -1 : 1,
        );
      const start = Number(params.pageToken ?? 0);
      const end = start + params.maxResults;
      return {
        users: listed(all.slice(start, end)),
        nextPageToken: end < all.length ? String(end) : undefined,
      };
    },
  });

  options.model = model;
  const directory = createDirectory(options);
  const now = (kind) => list(kind, directory.clock());
  const isBelow = (path) => lower(`${path}/`).startsWith(`${ROOT}/`);
  return {
    ...directory,
    /** Somebody else changes a user or a unit. */
    change: (kind, key, change) => {
      const at = directory.clock();
      const entry = find(kind, key, at);
      entry.until = at;
      add(kind, { ...entry.item, ...change }, at);
    },
    /** Somebody else adds an entry. */
    add: (kind, item) => add(kind, item, directory.clock()),
    /** Each user that ever existed below the root, also a deleted one. */
    everMade: () =>
      world.users.map(({ item }) => item).filter(({ id }) => !/^real/.test(id)),
    testUsers: () =>
      clone(now('users').filter(({ orgUnitPath }) => isBelow(orgUnitPath))),
    testUnits: () =>
      now('orgunits')
        .map(({ orgUnitPath }) => orgUnitPath)
        .filter((path) => isBelow(path) && path !== ROOT),
    categories: () => now('schemas').map(({ schemaName }) => schemaName),
    /** All that no request may change. */
    outside: () =>
      clone({
        users: now('users').filter(({ id }) => /^real/.test(id)),
        units: now('orgunits').filter(({ orgUnitId }) =>
          /^id:(real|test-root)/.test(orgUnitId),
        ),
        categories: now('schemas').filter(({ schemaId }) =>
          /^real/.test(schemaId),
        ),
      }),
  };
}
