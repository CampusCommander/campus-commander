/**
 * The review seed of S1 design section 3.12 (Q7, Q10, E15).
 *
 * The command creates one platform user per identity pair under the configured
 * issuer. It then creates the two roles, the three OrgUnit collections, and the
 * two assignments of `docs/research/ou-scoped-access-planning-baseline.md`
 * section 8 through the access save functions of
 * `039-ou-scoped-access.sql` section 12.
 *
 * The seed writes access rows only through `cc.create_access_role`,
 * `cc.create_org_unit_collection`, and `cc.create_access_assignment`. Its one
 * direct write is the principal row and its access-granted event, as
 * `004-application-invitations.sql:159-170` writes them.
 *
 * The sign-in identity is the issuer and the subject. This module takes no
 * other identity value, stores none, and sends none.
 *
 * The command is a development command. No image copies it, and it refuses
 * unless the mock control answer lists the stored customer (E15).
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export class SeedRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'SeedRefusal';
  }
}

/** The refusal texts. The command prints one of these and exits 1. */
export const SEED_REFUSALS = {
  phase: 'The access seed requires the Phase 3 profile.',
  issuer: 'A seed issuer differs from the configured issuer.',
  arguments:
    'Provide the profile, the operator file, --mock-control, and one or two --issuer and --subject pairs.',
  pairs: 'Provide one or two identity pairs with a non-empty subject each.',
  operator: 'Use the separate application migration role.',
  connection: 'The installation holds no Google connection customer.',
  mock: 'The mock control answer does not list the stored customer.',
  actor: 'No enabled principal holds platform-users:manage.',
  identity: 'The identity already has an application record.',
  units:
    'The synced hierarchy lacks a baseline OrgUnit. Refresh the OrgUnit hierarchy first.',
};

/** The fixed text of any failure that is not a refusal. It holds no secret. */
export const SEED_FAILURE =
  'Access seed failed. Check the profile, the operator file, the mock control, and the database connection.';

/** The display name of each pair, in pair order (S1 design section 3.12). */
export const SEED_DISPLAY_NAMES = ['Lee Tran', 'Ana Diaz'];

/** The six OrgUnit paths of baseline section 8. */
export const BASELINE_PATHS = [
  '/Schools/Smith',
  '/Schools/Smith/Students',
  '/Schools/Smith/Staff',
  '/Schools/Jones',
  '/Schools/Jones/Students',
  '/District Office',
];

/**
 * The two roles of baseline section 8. Device Export joins Building Technician
 * for state 17 (accepted default 5 of the v2 notes).
 */
export const ROLE_DEFINITIONS = [
  {
    name: 'Building Technician',
    permissions: [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'devices:export',
      'users:read',
    ],
  },
  {
    name: 'Tech Lead',
    permissions: ['devices:read', 'users:read', 'jobs:read'],
  },
];

/** The three collections of baseline section 8. Each entry includes descendants. */
export const COLLECTION_DEFINITIONS = [
  { name: 'Smith Elementary', paths: ['/Schools/Smith'] },
  { name: 'Jones Middle', paths: ['/Schools/Jones'] },
  { name: 'North Cluster', paths: ['/Schools/Smith', '/Schools/Jones'] },
];

/** The two assignments of baseline section 8, by person, role, and collection index. */
export const ASSIGNMENT_DEFINITIONS = [
  { person: 0, role: 0, collection: 0 },
  { person: 1, role: 1, collection: 2 },
];

/** The identity pairs of the review scenario, in pair order. */
export const SEED_SUBJECTS = ['tech-lee', 'lead-diaz'];

/** The one collection name of a timing seed with `--collection-path` (S1 design section 5). */
export const TIMING_COLLECTION = 'Timing scope';

const CONNECTION_SQL =
  'SELECT customer_id FROM cc.google_connection WHERE singleton';
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(7240173008::bigint)';
const ACTOR_SQL = `SELECT p.id,p.permission_version FROM cc.application_principals p
  WHERE p.enabled AND EXISTS(SELECT 1 FROM cc.application_grants g
    WHERE g.principal_id=p.id AND g.action='platform-users:manage'
      AND g.scope='{"kind":"platform"}'::jsonb)
  ORDER BY p.created_at,p.id LIMIT 1`;
const EXISTING_SQL =
  'SELECT 1 FROM cc.application_principals WHERE issuer=$1 AND subject=$2';
const UNITS_SQL = `SELECT org_unit_path,org_unit_id FROM cc.org_units
  WHERE customer_id=$1 AND org_unit_path=ANY($2) AND removed_at IS NULL`;
const PRINCIPAL_SQL = `INSERT INTO cc.application_principals(id,issuer,subject,display_name)
  VALUES($1,$2,$3,$4)`;
const EVENT_SQL = `INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope)
  VALUES(gen_random_uuid(),$1,'access-granted',$2,$3,'{"kind":"platform"}')`;
const ROLE_SQL =
  'SELECT cc.create_access_role($1,$2,$3,$4::text[],$5) AS answer';
const COLLECTION_SQL =
  'SELECT cc.create_org_unit_collection($1,$2,$3,$4::jsonb,$5) AS answer';
const ASSIGNMENT_SQL =
  'SELECT cc.create_access_assignment($1,$2,$3,$4,$5,$6) AS answer';
const COUNT_SQL = `SELECT count(*) AS devices FROM cc.devices d
  WHERE d.customer_id=$1 AND EXISTS(SELECT 1 FROM cc.access_scope_paths s
    WHERE s.principal_id=$2 AND s.action='devices:read' AND s.org_unit_path=d.org_unit_path)`;

/** Check the pair count, the subject text, and the duplicate rule. */
function checkPairShape(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 1 || pairs.length > 2)
    throw new SeedRefusal(SEED_REFUSALS.pairs);
  const seen = new Set();
  for (const pair of pairs) {
    if (typeof pair?.issuer !== 'string' || typeof pair?.subject !== 'string')
      throw new SeedRefusal(SEED_REFUSALS.pairs);
    if (pair.subject.trim() === '') throw new SeedRefusal(SEED_REFUSALS.pairs);
    const key = `${pair.issuer}\n${pair.subject}`;
    if (seen.has(key)) throw new SeedRefusal(SEED_REFUSALS.pairs);
    seen.add(key);
  }
}

/**
 * Parse the command line in strict mode. An unknown option refuses, and so does
 * a pair list that does not name one or two issuers with their subjects.
 */
export function parseSeedArguments(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        'mock-control': { type: 'string' },
        issuer: { type: 'string', multiple: true },
        subject: { type: 'string', multiple: true },
        'collection-path': { type: 'string' },
      },
    });
  } catch {
    throw new SeedRefusal(SEED_REFUSALS.arguments);
  }
  const [configPath, operatorPath, ...extra] = parsed.positionals;
  const mockControl = parsed.values['mock-control'];
  const collectionPath = parsed.values['collection-path'];
  if (!configPath || !operatorPath || extra.length || !mockControl)
    throw new SeedRefusal(SEED_REFUSALS.arguments);
  let control;
  try {
    control = new URL(mockControl);
  } catch {
    throw new SeedRefusal(SEED_REFUSALS.arguments);
  }
  if (!['http:', 'https:'].includes(control.protocol))
    throw new SeedRefusal(SEED_REFUSALS.arguments);
  const issuers = parsed.values.issuer ?? [];
  const subjects = parsed.values.subject ?? [];
  if (issuers.length !== subjects.length)
    throw new SeedRefusal(SEED_REFUSALS.pairs);
  const pairs = issuers.map((issuer, index) => ({
    issuer,
    subject: subjects[index],
  }));
  checkPairShape(pairs);
  return {
    configPath,
    operatorPath,
    mockControl: `${control.origin}${control.pathname.replace(/\/+$/, '')}`,
    pairs,
    ...(collectionPath === undefined ? {} : { collectionPath }),
  };
}

/** Read the mock domain list. A failed call, a refused answer, or a non-list answer refuses. */
async function readMockDomains(mockControl, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${mockControl}/domains`);
  } catch {
    throw new SeedRefusal(SEED_REFUSALS.mock);
  }
  if (!response || response.status !== 200)
    throw new SeedRefusal(SEED_REFUSALS.mock);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new SeedRefusal(SEED_REFUSALS.mock);
  }
  if (!Array.isArray(body)) throw new SeedRefusal(SEED_REFUSALS.mock);
  return body;
}

/**
 * Seed the scenario of baseline section 8 on one database connection.
 *
 * Every refusal comes before the transaction, or rolls back every row. Each
 * save call binds its values and passes a new correlation identifier, so no
 * statement text holds a value of the request.
 */
export async function seedAccess(
  client,
  {
    pairs,
    configuredIssuer,
    phase,
    mockControl,
    fetch: fetchImpl = globalThis.fetch,
    collectionPath,
  } = {},
) {
  if (phase !== 3) throw new SeedRefusal(SEED_REFUSALS.phase);
  checkPairShape(pairs);
  // A timing seed takes one identity pair, one role, and one collection (S1 design section 5).
  if (collectionPath !== undefined && pairs.length !== 1)
    throw new SeedRefusal(SEED_REFUSALS.pairs);
  for (const pair of pairs)
    if (pair.issuer !== configuredIssuer)
      throw new SeedRefusal(SEED_REFUSALS.issuer);

  const connection = await client.query(CONNECTION_SQL);
  if (!connection.rowCount) throw new SeedRefusal(SEED_REFUSALS.connection);
  const customerId = connection.rows[0].customer_id;

  const domains = await readMockDomains(mockControl, fetchImpl);
  if (!domains.some((entry) => entry?.customerId === customerId))
    throw new SeedRefusal(SEED_REFUSALS.mock);

  await client.query('BEGIN');
  try {
    await client.query(LOCK_SQL);
    const actor = await client.query(ACTOR_SQL);
    if (!actor.rowCount) throw new SeedRefusal(SEED_REFUSALS.actor);
    const actorId = actor.rows[0].id;
    const actorVersion = actor.rows[0].permission_version;

    for (const pair of pairs) {
      const existing = await client.query(EXISTING_SQL, [
        pair.issuer,
        pair.subject,
      ]);
      if (existing.rowCount) throw new SeedRefusal(SEED_REFUSALS.identity);
    }

    const unitPaths =
      collectionPath === undefined ? BASELINE_PATHS : [collectionPath];
    const unitAnswer = await client.query(UNITS_SQL, [customerId, unitPaths]);
    const unitIds = new Map(
      unitAnswer.rows.map((row) => [row.org_unit_path, row.org_unit_id]),
    );
    for (const path of unitPaths)
      if (!unitIds.has(path)) throw new SeedRefusal(SEED_REFUSALS.units);

    const people = [];
    for (const [index, pair] of pairs.entries()) {
      const principalId = randomUUID();
      const displayName = SEED_DISPLAY_NAMES[index];
      await client.query(PRINCIPAL_SQL, [
        principalId,
        pair.issuer,
        pair.subject,
        displayName,
      ]);
      await client.query(EVENT_SQL, [actorId, randomUUID(), principalId]);
      people.push({ subject: pair.subject, displayName, principalId });
    }

    const roleDefinitions =
      collectionPath === undefined ? ROLE_DEFINITIONS : [ROLE_DEFINITIONS[0]];
    const collectionDefinitions =
      collectionPath === undefined
        ? COLLECTION_DEFINITIONS
        : [{ name: TIMING_COLLECTION, paths: [collectionPath] }];
    const assignmentDefinitions =
      collectionPath === undefined
        ? ASSIGNMENT_DEFINITIONS
        : [{ person: 0, role: 0, collection: 0 }];

    const roles = [];
    for (const definition of roleDefinitions) {
      const saved = await client.query(ROLE_SQL, [
        actorId,
        actorVersion,
        definition.name,
        definition.permissions,
        randomUUID(),
      ]);
      roles.push(saved.rows[0].answer.role);
    }

    const collections = [];
    for (const definition of collectionDefinitions) {
      const entries = definition.paths.map((path) => ({
        orgUnitId: unitIds.get(path),
        includeDescendants: true,
      }));
      const saved = await client.query(COLLECTION_SQL, [
        actorId,
        actorVersion,
        definition.name,
        JSON.stringify(entries),
        randomUUID(),
      ]);
      collections.push(saved.rows[0].answer.collection);
    }

    const assignments = [];
    for (const definition of assignmentDefinitions) {
      if (definition.person >= people.length) continue;
      const principalId = people[definition.person].principalId;
      const roleId = roles[definition.role].roleId;
      const collectionId = collections[definition.collection].collectionId;
      const saved = await client.query(ASSIGNMENT_SQL, [
        actorId,
        actorVersion,
        principalId,
        roleId,
        collectionId,
        randomUUID(),
      ]);
      assignments.push({
        assignmentId: saved.rows[0].answer.assignment.assignmentId,
        principalId,
        role: roles[definition.role].name,
        collection: collections[definition.collection].name,
      });
    }

    const counts = [];
    for (const person of people) {
      const counted = await client.query(COUNT_SQL, [
        customerId,
        person.principalId,
      ]);
      counts.push({
        principalId: person.principalId,
        devices: Number(counted.rows[0].devices),
      });
    }

    await client.query('COMMIT');
    return {
      people,
      roles: roles.map((role) => ({
        roleId: role.roleId,
        name: role.name,
        permissions: role.permissions,
      })),
      collections: collections.map((collection) => ({
        collectionId: collection.collectionId,
        name: collection.name,
        entryPaths: collection.entries.map((entry) => entry.lastKnownPath),
      })),
      assignments,
      counts,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * Run the command. The profile and the operator file follow
 * `application-access-cli.mjs:10-52`, so the connection uses the migration role
 * and its secret reference. No password reaches the command line.
 */
async function main() {
  let client;
  try {
    const options = parseSeedArguments(process.argv.slice(2));
    const { readFile } = await import('node:fs/promises');
    const { parseDeploymentConfig, secretReferenceSchema } = await import(
      '../../dist/deployment/lib/deployment.js'
    );
    const { connectDatabase } = await import('../postgres/index.mjs');
    const { secretPath } = await import('../redis/runtime.mjs');
    const config = parseDeploymentConfig(
      JSON.parse(await readFile(options.configPath, 'utf8')),
    );
    if (config.phase !== 3 || !config.applicationAuth)
      throw new SeedRefusal(SEED_REFUSALS.phase);
    const operator = JSON.parse(await readFile(options.operatorPath, 'utf8'));
    if (
      !/^[a-z][a-z0-9_-]{0,62}$/.test(operator.migrationRole) ||
      operator.migrationRole === config.services.applicationDatabase.role
    )
      throw new SeedRefusal(SEED_REFUSALS.operator);
    const reference = secretReferenceSchema.parse(
      operator.migrationPasswordSecretRef,
    );
    client = await connectDatabase(
      {
        ...config.services.applicationDatabase,
        role: operator.migrationRole,
        passwordSecretRef: reference,
      },
      (secret) => readFile(secretPath(secret)),
    );
    const answer = await seedAccess(client, {
      pairs: options.pairs,
      configuredIssuer: config.applicationAuth.issuer,
      phase: config.phase,
      mockControl: options.mockControl,
      ...(options.collectionPath === undefined
        ? {}
        : { collectionPath: options.collectionPath }),
    });
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof SeedRefusal ? error.message : SEED_FAILURE}\n`,
    );
    process.exitCode = 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
