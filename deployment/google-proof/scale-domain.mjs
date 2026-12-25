/**
 * Create, count, and remove a made-up district below the test root of a real Google domain.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs <seed|verify|remove> <key-file> <subject> <client-id> <domain> <root> [<users>]
 *
 * Real accounts and units stand outside the test root, and the Google permissions cover all of them.
 * `requireRequest` decides each request. It is the only protection of these accounts and units.
 * The rules and the order of a live run are in docs/testing/scale-domain.md.
 */
import { createHash } from 'node:crypto';
import { accountRefusal, halt, holdsOnly } from './user-account-live.mjs';
import { schemasUrl, summarizeSchema, userUrl } from './user-clear-live.mjs';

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
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== 'object') return value;
  const names = Object.keys(value).filter((name) => !VOLATILE.includes(name));
  return Object.fromEntries(
    names.sort().map((name) => [name, stable(value[name])]),
  );
};
/** The digest of an ID or of a resource. The order of the keys decides nothing. */
export const fingerprint = (value) =>
  createHash('sha256')
    .update(JSON.stringify(stable(value)) ?? '')
    .digest('hex');

/** The segments of a unit path in lower case, or null for a path that can name another unit. */
function segmentsOf(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  const segments = path.slice(1).toLowerCase().split('/');
  const isPlain = (segment) =>
    /^[^%\\]+$/.test(segment) && segment !== '.' && segment !== '..';
  return segments.every(isPlain) ? segments : null;
}

/** The levels of a path below the root. The root has 0, and a path outside has null. */
export function levelBelow(root, path) {
  const top = segmentsOf(root);
  const segments = segmentsOf(path);
  if (top === null || segments === null) return null;
  return top.every((segment, index) => segment === segments[index])
    ? segments.length - top.length
    : null;
}

export function isTestAddress(address, domain) {
  const [local, ...rest] = String(address).toLowerCase().split('@');
  return /^cc-test-[1-9]\d*$/.test(local) && rest.join('@') === domain;
}

/** The names and the types of the fields, in one order. */
const shapeOf = (schema) => {
  const { schemaName, fields = [] } = summarizeSchema(schema) ?? {};
  const shapes = fields.map((field) => Object.values(field).join(' '));
  return [schemaName, ...shapes.sort()].join();
};
const isOwnCategory = (schema) => shapeOf(schema) === shapeOf(CATEGORY_BODY);

/** The reason that forbids a write on the user of a read, or null. */
export function userRefusal(user, { domain, root, subject, outside }) {
  const { id, primaryEmail, orgUnitPath } = user ?? {};
  const refusal = accountRefusal(
    { httpStatus: 200, body: user },
    { subject, testUser: String(primaryEmail) },
  );
  if (![null, 'user-is-suspended', 'user-is-archived'].includes(refusal))
    return refusal;
  // Google also finds a user by an address or an alias, so only a plain ID names a user.
  if (!/^[\w-]+$/.test(id)) return 'id';
  if (outside.has(fingerprint(id))) return 'outside-id';
  if (!isTestAddress(primaryEmail, domain)) return 'address';
  return levelBelow(root, orgUnitPath) === null ? 'unit' : null;
}

const placesOf = (baseUrl) => ({
  users: `${baseUrl}/users`,
  units: `${baseUrl}/customer/my_customer/orgunits`,
  schemas: schemasUrl(baseUrl),
});
const unitUrl = (baseUrl, path) =>
  placesOf(baseUrl).units + path.split('/').map(encodeURIComponent).join('/');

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
    const isKnown = scope.outside.has(fingerprint(key));
    const admitted =
      isTestAddress(key, domain) || (/^[\w-]+$/.test(key) && !isKnown);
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
    const refusal = userRefusal(fresh, scope);
    if (refusal !== null) refuse(refusal);
  } else if (fresh && is('DELETE', unitUrl(baseUrl, `${fresh.orgUnitPath}`))) {
    if (!(levelBelow(root, fresh.orgUnitPath) >= 1)) refuse('unit');
    if (scope.outside.has(fingerprint(fresh.orgUnitId))) refuse('outside-id');
  } else refuse('kind');
}
