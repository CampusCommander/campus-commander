import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  ASSET_ACTIONS,
  assetActionIncludes,
  wholeDomainActions,
} from '@campus/application-contracts';
import {
  ACCESS_COLLECTION_DETAILS_SQL,
  ACCESS_COLLECTIONS_SQL,
} from '../../api/src/app/access/access-collection-list.ts';
import {
  ACCESS_UNITS_SQL,
  parseAccessUnits,
} from '../../api/src/app/access/access-units.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * S1-B1 (design section 4 row): the hierarchy, the access definitions, the effective scope, the
 * hierarchy publish, the sync wrapper, and the manual refresh pair. Every check states the
 * principal, the assignments with their roles and collections, the hierarchy revision, and the
 * expected row count first (OU design :386-387). Fixture times come from the database clock, and a
 * time that a later call compares is read as text. The suite deletes every row that it adds and
 * restores every row that it changes, and principals with unique subjects stay.
 */
export async function qualifyAccessScope({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
  const principals = [];
  const grants = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const tables = [
    'org_units',
    'org_unit_hierarchy',
    'access_roles',
    'asset_actions',
    'access_role_actions',
    'org_unit_collections',
    'org_unit_collection_entries',
    'access_assignments',
    'access_scope_paths',
    'access_definition_changes',
  ];
  const added = {
    credentials: [],
    jobs: [],
    events: [],
    changes: [],
  };
  const saved = {
    device: (
      await migrator.query(
        'SELECT * FROM cc.device_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).rows[0],
    user: (
      await migrator.query(
        'SELECT * FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).rows[0],
    connection,
    principals: new Map(),
  };
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const sql = (text, values = []) => migrator.query(text, values);
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
  const role = (await runtime.query('SELECT current_user AS name')).rows[0]
    .name;
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejects = async (promise, expected = {}) => {
    try {
      await promise;
    } catch (error) {
      if (expected.code && error.code !== expected.code)
        throw new Error(
          `error ${error.code} instead of ${expected.code}: ${error.message}`,
        );
      if (expected.detail && error.detail !== expected.detail)
        throw new Error(
          `detail ${error.detail} instead of ${expected.detail}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };
  const text = async (query) =>
    (await migrator.query(query)).rows[0]?.now ?? null;
  const now = () => text('SELECT clock_timestamp()::text AS now');

  /** A platform user of the fixture. */
  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b1-${label}-${randomUUID()}`, `S1B1 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const district = (customerId) => ({ kind: 'district', customerId });
  const grant = async (principalId, action, scope = platform) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
    grants.push(id);
    return id;
  };
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  /** A platform user that holds every action at platform scope, as bootstrap confirms one. */
  const platformAdmin = async (label) => {
    const id = await principal(label);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions) await grant(id, action);
    return id;
  };
  const roleOf = async (name, actions) => {
    const id = randomUUID();
    await sql('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    roles.push(id);
    for (const action of actions)
      await sql(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const collectionOf = async (name, entries = []) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    collections.push(id);
    for (const [orgUnitId, includeDescendants] of entries)
      await sql(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
          VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, orgUnitId, includeDescendants, customer],
      );
    return id;
  };
  const assignmentOf = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    assignments.push(id);
    return id;
  };
  const builtinRole = async (builtin) =>
    (
      await sql('SELECT role_id FROM cc.access_roles WHERE builtin=$1', [
        builtin,
      ])
    ).rows[0].role_id;
  const publish = async (units, requester, at = generation) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      at,
      JSON.stringify(units),
      requester,
    ]);
  const recompute = (ids) =>
    sql('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const coverage = (principalId, action, version = 1) =>
    answer(runtime, 'SELECT cc.asset_coverage($1,$2,$3) AS result', [
      principalId,
      version,
      action,
    ]);
  const coversDomain = (principalId, action, version = 1) =>
    answer(runtime, 'SELECT cc.asset_covers_domain($1,$2,$3) AS result', [
      principalId,
      version,
      action,
    ]);
  const scopePaths = async (principalId, action) =>
    (
      await sql(
        'SELECT org_unit_path,assignment_id FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2 ORDER BY org_unit_path',
        [principalId, action],
      )
    ).rows;
  const hierarchy = async () =>
    (
      await sql('SELECT * FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
        customer,
      ])
    ).rows[0] ?? null;
  const unitCount = async () =>
    (
      await sql(
        'SELECT count(*)::int AS count FROM cc.org_units WHERE customer_id=$1',
        [customer],
      )
    ).rows[0].count;
  const restoreRow = async (
    table,
    row,
    key = 'customer_id',
    keyValue = customer,
  ) => {
    if (!row) {
      await sql(`DELETE FROM cc.${table} WHERE ${key}=$1`, [keyValue]);
      return;
    }
    const columns = Object.keys(row).filter((column) => column !== key);
    await sql(
      `UPDATE cc.${table} SET ${columns.map((column, index) => `${column}=$${index + 2}`).join(',')} WHERE ${key}=$1`,
      [keyValue, ...columns.map((column) => row[column])],
    );
  };
  const smithTree = () => UNITS.map((unit) => ({ ...unit }));
  const renamedTree = (from, to) =>
    UNITS.map((unit) => ({
      ...unit,
      orgUnitPath:
        unit.orgUnitPath === from || unit.orgUnitPath.startsWith(`${from}/`)
          ? `${to}${unit.orgUnitPath.slice(from.length)}`
          : unit.orgUnitPath,
    }));
  const extraUnit = {
    orgUnitId: '03gen1d',
    name: 'Grade 1D',
    orgUnitPath: '/Schools/Smith/Students/1A/1B/1C/1D',
    parentOrgUnitId: '03gen1c',
  };

  try {
    // V1: the version refusal of both coverage functions (S1 design :70).
    await check(
      'V1: an enabled principal at another version is refused by both coverage functions',
      async () => {
        // Preconditions: principal V1, enabled with version 1, no grant, no assignment; no hierarchy; 0 expected rows.
        const actor = await principal('v1');
        await rejects(coverage(actor, 'devices:read', 2), {
          code: '42501',
          detail: 'permission-version',
        });
        await rejects(coversDomain(actor, 'devices:read', 2), {
          code: '42501',
          detail: 'permission-version',
        });
        assert.equal(await coverage(actor, 'devices:read'), null);
        assert.equal(await coversDomain(actor, 'devices:read'), false);
        // An unknown principal answers null and false even at another version, because no version
        // refusal names it (V1, V2).
        const unknown = randomUUID();
        assert.equal(await coverage(unknown, 'devices:read', 2), null);
        assert.equal(await coversDomain(unknown, 'devices:read', 2), false);
      },
    );

    // V2: the enabled principal rule.
    await check(
      'V2: a disabled principal answers null and false although it holds a grant and an assignment',
      async () => {
        // Preconditions: principal V2, disabled, with a platform devices:read grant and an Asset Super Admin assignment; no hierarchy; 0 expected rows.
        const actor = await principal('v2', { enabled: false });
        await grant(actor, 'devices:read');
        await assignmentOf(actor, await builtinRole('asset-super-admin'), null);
        assert.equal(await coverage(actor, 'devices:read'), null);
        assert.equal(await coversDomain(actor, 'devices:read'), false);
        // A disabled principal at another version answers null and false, because the enabled rule
        // comes first (V1, V2).
        assert.equal(await coverage(actor, 'devices:read', 2), null);
        assert.equal(await coversDomain(actor, 'devices:read', 2), false);
      },
    );

    // V3: the grant sources (EC2).
    await check(
      'V3: a platform grant and a district grant of the connection customer answer all',
      async () => {
        // Preconditions: principals V3 platform, district, other, and action; a platform grant, a district grant of C0123456, a district grant of C9999999, and a users:read grant; no hierarchy; 0 expected rows.
        const platformActor = await principal('v3-platform');
        await grant(platformActor, 'devices:read');
        assert.equal(await coverage(platformActor, 'devices:read'), 'all');
        const districtActor = await principal('v3-district');
        await grant(districtActor, 'devices:read', district(customer));
        assert.equal(await coverage(districtActor, 'devices:read'), 'all');
        const otherActor = await principal('v3-other');
        await grant(otherActor, 'devices:read', district('C9999999'));
        assert.equal(await coverage(otherActor, 'devices:read'), null);
        const otherAction = await principal('v3-action');
        await grant(otherAction, 'users:read');
        assert.equal(await coverage(otherAction, 'devices:write'), null);
        assert.equal(await coverage(otherAction, 'users:read'), 'all');
      },
    );

    // V4: the Asset Super Admin role (B20).
    await check(
      'V4: an Asset Super Admin assignment answers all for each of the 14 actions',
      async () => {
        // Preconditions: principal V4 with one Asset Super Admin assignment and a null collection; no hierarchy; 0 expected rows.
        const actor = await principal('v4');
        await assignmentOf(actor, await builtinRole('asset-super-admin'), null);
        for (const action of ASSET_ACTIONS)
          assert.equal(
            await coverage(actor, action),
            'all',
            `${action} is not all`,
          );
      },
    );

    // V5: the scoped answer and the schema-manage rule (B5).
    await check(
      'V5: a path row answers scoped, a schema-manage role answers scoped without a row, and a non-asset action raises 22023',
      async () => {
        // Preconditions: principals V5 scoped (Device Reader at V5 Smith), schema (Schema Manager at V5 Schema), and bare; revision 1 with 11 units; 1, 0, and 0 expected rows.
        const smithRole = await roleOf('V5 Device Reader', ['devices:read']);
        const smith = await collectionOf('V5 Smith', [
          ['03ph8a2z1smith', false],
        ]);
        const scopedActor = await principal('v5-scoped');
        await assignmentOf(scopedActor, smithRole, smith);
        await publish(smithTree(), scopedActor);
        assert.equal(await coverage(scopedActor, 'devices:read'), 'scoped');
        const schemaRole = await roleOf('V5 Schema Manager', [
          'users:schema-manage',
        ]);
        const schemaCollection = await collectionOf('V5 Schema', [
          ['03ph8a2z1smith', false],
        ]);
        const schemaActor = await principal('v5-schema');
        await assignmentOf(schemaActor, schemaRole, schemaCollection);
        await recompute([schemaActor]);
        assert.deepEqual(
          await scopePaths(schemaActor, 'users:schema-manage'),
          [],
        );
        assert.equal(
          await coverage(schemaActor, 'users:schema-manage'),
          'scoped',
        );
        const bare = await principal('v5-bare');
        assert.equal(await coverage(bare, 'devices:read'), null);
        assert.equal(await coverage(bare, 'devices:write'), null);
        await rejects(
          answer(runtime, 'SELECT cc.asset_coverage($1,$2,$3) AS result', [
            bare,
            1,
            'platform-users:read',
          ]),
          { code: '22023' },
        );
      },
    );

    // V6: the domain coverage rule (default 16).
    await check(
      'V6: the root with Include descendants answers true, and the other four cases answer false',
      async () => {
        // Preconditions: principals V6 root (Device Writer at V6 Root with descendants and User Writer at V6 Users with descendants), plain (the root without descendants), child (Schools with descendants), and all (a platform devices:read grant); revision 1 with 11 units; 11, 9, 1, and 0 expected rows.
        const actor = await principal('v6');
        const writer = await roleOf('V6 Device Writer', ['devices:write']);
        const rootCollection = await collectionOf('V6 Root', [
          ['03ph8a2z1root', true],
        ]);
        await assignmentOf(actor, writer, rootCollection);
        // The target action holds coverage through a child assignment, which does not cover the domain.
        const targetWriter = await roleOf('V6 User Writer', ['users:write']);
        const targetCollection = await collectionOf('V6 Users', [
          ['03ph8a2z1schools', true],
        ]);
        await assignmentOf(actor, targetWriter, targetCollection);
        await publish(smithTree(), actor);
        await recompute([actor]);
        assert.equal(await coversDomain(actor, 'devices:write'), true);
        // The included action answers true as well.
        assert.equal(await coversDomain(actor, 'devices:read'), true);
        // The root without descendants answers false.
        const plainActor = await principal('v6-plain');
        const plainCollection = await collectionOf('V6 Plain Root', [
          ['03ph8a2z1root', false],
        ]);
        await assignmentOf(plainActor, writer, plainCollection);
        await recompute([plainActor]);
        assert.equal(await coversDomain(plainActor, 'devices:write'), false);
        // A child with descendants answers false.
        const childActor = await principal('v6-child');
        const childCollection = await collectionOf('V6 Child', [
          ['03ph8a2z1schools', true],
        ]);
        await assignmentOf(childActor, writer, childCollection);
        await recompute([childActor]);
        assert.equal(await coversDomain(childActor, 'devices:write'), false);
        // The target action has coverage through a child assignment, and the root entry of another
        // assignment does not extend it, so the answer is false (V6).
        assert.equal(await coverage(actor, 'users:write'), 'scoped');
        assert.equal(await coversDomain(actor, 'users:write'), false);
        // Coverage all answers true without a collection (V6).
        const allActor = await principal('v6-all');
        await grant(allActor, 'devices:read');
        assert.equal(await coverage(allActor, 'devices:read'), 'all');
        assert.equal(await coversDomain(allActor, 'devices:read'), true);
        // Without a hierarchy row the answer is false.
        await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customer,
        ]);
        assert.equal(await coversDomain(actor, 'devices:write'), false);
        const recreated = await publish(smithTree(), actor);
        assert.equal(recreated.unitCount, UNITS.length);
        assert.equal(await coversDomain(actor, 'devices:write'), true);
      },
    );

    // R1: the Include descendants rule (B9, B10).
    await check(
      'R1: Include descendants off adds the entry path only, and on adds three levels',
      async () => {
        // Preconditions: principals R1 off (Device Reader at R1 Off) and on (R1 On with descendants); revision 0 with 11 units; 1 and 6 expected rows.
        const reader = await roleOf('R1 Device Reader', ['devices:read']);
        const off = await collectionOf('R1 Off', [['03ph8a2z1smith', false]]);
        const offActor = await principal('r1-off');
        await assignmentOf(offActor, reader, off);
        const on = await collectionOf('R1 On', [['03ph8a2z1smith', true]]);
        const onActor = await principal('r1-on');
        await assignmentOf(onActor, reader, on);
        await publish(smithTree(), onActor);
        await recompute([offActor, onActor]);
        assert.deepEqual(
          (await scopePaths(offActor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        assert.deepEqual(
          (await scopePaths(onActor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          [
            '/Schools/Smith',
            '/Schools/Smith/Staff',
            '/Schools/Smith/Students',
            '/Schools/Smith/Students/1A',
            '/Schools/Smith/Students/1A/1B',
            '/Schools/Smith/Students/1A/1B/1C',
          ],
        );
      },
    );

    // R2: the missing entry rule (default 10).
    await check(
      'R2: an entry of an absent unit adds no row and the other entries keep their rows',
      async () => {
        // Preconditions: principal R2 (Device Reader at R2 Missing: Smith and the absent id:03missing); revision 0 with 11 units; 1 expected row.
        const reader = await roleOf('R2 Device Reader', ['devices:read']);
        const collection = await collectionOf('R2 Missing', [
          ['03ph8a2z1smith', false],
          ['id:03missing', true],
        ]);
        const actor = await principal('r2');
        await assignmentOf(actor, reader, collection);
        await recompute([actor]);
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        const entry = (
          await sql(
            'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
            [collection, 'id:03missing'],
          )
        ).rows[0];
        assert.equal(entry.last_known_path, null);
      },
    );

    // R3: two assignments over one path (B15, B16).
    await check(
      'R3: two assignments over one path write one row each, and the other keeps its rows',
      async () => {
        // Preconditions: principal R3 with two roles over R3 Overlap (Smith); revision 0 with 11 units; 2 expected rows.
        const first = await roleOf('R3 First', ['devices:read']);
        const second = await roleOf('R3 Second', ['devices:read']);
        const collection = await collectionOf('R3 Overlap', [
          ['03ph8a2z1smith', false],
        ]);
        const actor = await principal('r3');
        const firstAssignment = await assignmentOf(actor, first, collection);
        const secondAssignment = await assignmentOf(actor, second, collection);
        await recompute([actor]);
        const rows = await scopePaths(actor, 'devices:read');
        assert.equal(rows.length, 2);
        assert.deepEqual(
          rows.map((row) => row.assignment_id).sort(),
          [firstAssignment, secondAssignment].sort(),
        );
        assert.equal(await coverage(actor, 'devices:read'), 'scoped');
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE assignment_id=$1',
              [firstAssignment],
            )
          ).rows[0].count,
          1,
        );
        await clearAccessRows(sql, { assignments: [firstAssignment] });
        await recompute([actor]);
        const kept = await scopePaths(actor, 'devices:read');
        assert.deepEqual(
          kept.map((row) => [row.org_unit_path, row.assignment_id]),
          [['/Schools/Smith', secondAssignment]],
        );
        assert.equal(await coverage(actor, 'devices:read'), 'scoped');
      },
    );

    // R4: the included and whole-domain actions (B3, B5).
    await check(
      'R4: a devices:write role writes devices:read rows, and the whole-domain and built-in roles write none',
      async () => {
        // Preconditions: principals R4 writer (devices:write at R4 Write), schema (users:schema-manage at R4 Schema), and super (Asset Super Admin); revision 0 with 11 units; 2, 0, and 0 expected rows.
        const writer = await roleOf('R4 Writer', ['devices:write']);
        const collection = await collectionOf('R4 Write', [
          ['03ph8a2z1smith', false],
        ]);
        const actor = await principal('r4');
        await assignmentOf(actor, writer, collection);
        await recompute([actor]);
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        assert.deepEqual(
          (await scopePaths(actor, 'devices:write')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        const schema = await roleOf('R4 Schema', ['users:schema-manage']);
        const schemaCollection = await collectionOf('R4 Schema', [
          ['03ph8a2z1root', true],
        ]);
        const schemaActor = await principal('r4-schema');
        await assignmentOf(schemaActor, schema, schemaCollection);
        await recompute([schemaActor]);
        assert.deepEqual(
          await scopePaths(schemaActor, 'users:schema-manage'),
          [],
        );
        const superActor = await principal('r4-super');
        await assignmentOf(
          superActor,
          await builtinRole('asset-super-admin'),
          null,
        );
        await recompute([superActor]);
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE principal_id=$1',
              [superActor],
            )
          ).rows[0].count,
          0,
        );
      },
    );

    // R5: the counters.
    await check(
      'R5: the recompute increments scope_revision of each named principal only and keeps permission_version',
      async () => {
        // Preconditions: principals R5 first, second, and untouched at version 1; revision 0 with 11 units; 0 expected rows.
        const first = await principal('r5-first');
        const second = await principal('r5-second');
        const untouched = await principal('r5-untouched');
        const before = new Map();
        for (const id of [first, second, untouched])
          before.set(id, await versionOf(id));
        await recompute([first, second]);
        for (const id of [first, second]) {
          const after = await versionOf(id);
          assert.equal(after.scope_revision, before.get(id).scope_revision + 1);
          assert.equal(
            after.permission_version,
            before.get(id).permission_version,
          );
        }
        const untouchedAfter = await versionOf(untouched);
        assert.equal(
          untouchedAfter.scope_revision,
          before.get(untouched).scope_revision,
        );
      },
    );

    // P1: the old generation and the disconnected connection (7.4 step 1).
    await check(
      'P1: another generation and a disconnected connection both refuse and change nothing',
      async () => {
        // Preconditions: principal P1 as requester; revision 0 with 11 units; 0 expected rows.
        const requester = await principal('p1');
        await publish(smithTree(), requester);
        const before = await hierarchy();
        const units = await unitCount();
        const paths = (
          await sql('SELECT count(*)::int AS count FROM cc.access_scope_paths')
        ).rows[0].count;
        await rejects(publish(smithTree(), requester, generation + 1), {
          code: 'P0001',
          detail: 'credential-changed',
        });
        await sql(
          'UPDATE cc.google_connection SET active=false WHERE singleton',
        );
        try {
          await rejects(publish(smithTree(), requester), {
            code: 'P0001',
            detail: 'connection-disconnected',
          });
        } finally {
          // The module keeps the connection active for its later checks, and its final restore
          // returns the row that the earlier suites left.
          await sql(
            'UPDATE cc.google_connection SET active=true WHERE singleton',
          );
        }
        const after = await hierarchy();
        assert.equal(after.revision, before.revision);
        assert.equal(after.unit_count, before.unit_count);
        assert.equal(await unitCount(), units);
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths',
            )
          ).rows[0].count,
          paths,
        );
      },
    );

    // P2: the rename (B12, B26).
    await check(
      'P2: a renamed unit keeps its ID, takes the new path with its descendants, and increments both revisions',
      async () => {
        // Preconditions: principal P2 (Device Reader at P2 Smith with descendants); revision 0 to 1 with 11 units; 6 expected rows.
        const reader = await roleOf('P2 Reader', ['devices:read']);
        const collection = await collectionOf('P2 Smith', [
          ['03ph8a2z1smith', true],
        ]);
        const actor = await principal('p2');
        await assignmentOf(actor, reader, collection);
        await publish(smithTree(), actor);
        const before = await hierarchy();
        const beforeVersion = await versionOf(actor);
        const entryBefore = (
          await sql(
            'SELECT org_unit_id,last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
            [collection],
          )
        ).rows[0];
        const answerValue = await publish(
          renamedTree('/Schools/Smith', '/Schools/Smith Elementary'),
          actor,
        );
        assert.equal(answerValue.revision, before.revision + 1);
        assert.equal(answerValue.unitCount, UNITS.length);
        const entryAfter = (
          await sql(
            'SELECT org_unit_id,last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
            [collection],
          )
        ).rows[0];
        assert.equal(entryAfter.org_unit_id, entryBefore.org_unit_id);
        assert.equal(entryAfter.last_known_path, '/Schools/Smith Elementary');
        const after = await versionOf(actor);
        assert.equal(after.scope_revision, beforeVersion.scope_revision + 1);
        assert.equal(
          after.permission_version,
          beforeVersion.permission_version,
        );
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          [
            '/Schools/Smith Elementary',
            '/Schools/Smith Elementary/Staff',
            '/Schools/Smith Elementary/Students',
            '/Schools/Smith Elementary/Students/1A',
            '/Schools/Smith Elementary/Students/1A/1B',
            '/Schools/Smith Elementary/Students/1A/1B/1C',
          ],
        );
      },
    );

    // P3: the exact path rule (default 6).
    await check(
      'P3: a letter case change replaces the scope rows and the old case finds no row',
      async () => {
        // Preconditions: principal P3 (Device Reader at P3 Case); revision 1 to 3 with 11 units; 1 expected row.
        const reader = await roleOf('P3 Reader', ['devices:read']);
        const collection = await collectionOf('P3 Case', [
          ['03ph8a2z1smith', false],
        ]);
        const actor = await principal('p3');
        await assignmentOf(actor, reader, collection);
        await publish(smithTree(), actor);
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        await publish(renamedTree('/Schools/Smith', '/Schools/smith'), actor);
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/smith'],
        );
        assert.equal(
          (
            await sql(
              "SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE principal_id=$1 AND action='devices:read' AND org_unit_path='/Schools/Smith'",
              [actor],
            )
          ).rows[0].count,
          0,
        );
      },
    );

    // P4: the deleted unit (default 10).
    await check(
      'P4: a deleted unit leaves the hierarchy, its entry keeps the last path, and it adds no row',
      async () => {
        // Preconditions: principal P4 (Device Reader at P4 Deleted: 1C); revision 3 to 5 with 11 then 10 units; 1 then 0 expected rows.
        const reader = await roleOf('P4 Reader', ['devices:read']);
        const collection = await collectionOf('P4 Deleted', [
          ['03gen1c', false],
        ]);
        const actor = await principal('p4');
        await assignmentOf(actor, reader, collection);
        await publish(smithTree(), actor);
        assert.deepEqual(
          (await scopePaths(actor, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith/Students/1A/1B/1C'],
        );
        await publish(
          smithTree().filter((unit) => unit.orgUnitId !== '03gen1c'),
          actor,
        );
        const rows = (
          await sql(
            'SELECT removed_at IS NOT NULL AS stamped,org_unit_path FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
            [customer, '03gen1c'],
          )
        ).rows;
        assert.equal(
          rows.length,
          1,
          'the omitted unit keeps its row with removed_at',
        );
        assert.equal(rows[0].stamped, true);
        assert.equal(rows[0].org_unit_path, '/Schools/Smith/Students/1A/1B/1C');
        const entry = (
          await sql(
            'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
            [collection, '03gen1c'],
          )
        ).rows[0];
        assert.equal(entry.last_known_path, '/Schools/Smith/Students/1A/1B/1C');
        assert.deepEqual(await scopePaths(actor, 'devices:read'), []);
      },
    );

    // P5: the unchanged tree.
    await check(
      'P5: a second publish of the same tree keeps the revision and the scope revision, and moves refreshed_at',
      async () => {
        // Preconditions: principal P5 (Device Reader at P5 Same: Smith); revision 5 to 6 with 10 then 11 units; 1 expected row.
        const reader = await roleOf('P5 Reader', ['devices:read']);
        const collection = await collectionOf('P5 Same', [
          ['03ph8a2z1smith', false],
        ]);
        const actor = await principal('p5');
        await assignmentOf(actor, reader, collection);
        await publish(smithTree(), actor);
        const before = await hierarchy();
        const beforeVersion = await versionOf(actor);
        const beforeText = (
          await sql(
            'SELECT refreshed_at::text AS now FROM cc.org_unit_hierarchy WHERE customer_id=$1',
            [customer],
          )
        ).rows[0].now;
        const answerValue = await publish(smithTree(), actor);
        assert.equal(answerValue.revision, before.revision);
        assert.equal(
          (await versionOf(actor)).scope_revision,
          beforeVersion.scope_revision,
        );
        assert.equal(
          (
            await sql(
              'SELECT refreshed_at > $2::timestamptz AS moved FROM cc.org_unit_hierarchy WHERE customer_id=$1',
              [customer, beforeText],
            )
          ).rows[0].moved,
          true,
        );
      },
    );

    // P7: the tree shape.
    await check(
      'P7: each invalid tree raises 22023 and changes nothing, and a path swap succeeds',
      async () => {
        // Preconditions: principal P7 as requester; revision 5 to 7 with 11 units; 0 expected rows.
        const requester = await principal('p7');
        await publish(smithTree(), requester);
        const before = await hierarchy();
        const units = await unitCount();
        const paths = (
          await sql('SELECT count(*)::int AS count FROM cc.access_scope_paths')
        ).rows[0].count;
        const twoRoots = smithTree().map((unit) =>
          unit.orgUnitId === '03ph8a2z1district'
            ? { ...unit, parentOrgUnitId: null }
            : unit,
        );
        const missingParent = smithTree().map((unit) =>
          unit.orgUnitId === '03gen1c'
            ? { ...unit, parentOrgUnitId: 'id:absent' }
            : unit,
        );
        const cycle = smithTree().map((unit) => {
          if (unit.orgUnitId === '03gen1a')
            return { ...unit, parentOrgUnitId: '03gen1c' };
          return unit;
        });
        const duplicateId = [
          ...smithTree(),
          { ...extraUnit, orgUnitId: '03gen1c' },
        ];
        const duplicatePath = [
          ...smithTree(),
          { ...extraUnit, orgUnitPath: '/Schools/Smith/Students/1A/1B/1C' },
        ];
        const outsideId = [
          ...smithTree(),
          { ...extraUnit, orgUnitId: 'id:03 bad' },
        ];
        // One required property is absent, and the tree must still reach 22023 (R1, P7).
        const missingName = smithTree().map((unit) =>
          unit.orgUnitId === '03ph8a2z1smith'
            ? {
                orgUnitId: unit.orgUnitId,
                orgUnitPath: unit.orgUnitPath,
                parentOrgUnitId: unit.parentOrgUnitId,
              }
            : unit,
        );
        const tooMany = [
          {
            orgUnitId: '03tree-root',
            name: 'Root',
            orgUnitPath: '/',
            parentOrgUnitId: null,
          },
          ...Array.from({ length: 10000 }, (_, index) => ({
            orgUnitId: `03tree-${index}`,
            name: `Unit ${index}`,
            orgUnitPath: `/Unit ${index}`,
            parentOrgUnitId: '03tree-root',
          })),
        ];
        for (const unitsValue of [
          twoRoots,
          missingParent,
          cycle,
          duplicateId,
          duplicatePath,
          outsideId,
          missingName,
          tooMany,
        ])
          await rejects(publish(unitsValue, requester), { code: '22023' });
        const after = await hierarchy();
        assert.equal(after.revision, before.revision);
        assert.equal(after.failure, null);
        assert.equal(await unitCount(), units);
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths',
            )
          ).rows[0].count,
          paths,
        );
        // A publish that swaps two paths succeeds, and the paths follow the IDs.
        const swapped = smithTree().map((unit) => {
          if (unit.orgUnitId === '03ph8a2z1jones')
            return { ...unit, orgUnitPath: '/District Office' };
          if (unit.orgUnitId === '03ph8a2z1district')
            return { ...unit, orgUnitPath: '/Schools/Jones' };
          return unit;
        });
        await publish(swapped, requester);
        assert.deepEqual(
          (
            await sql(
              "SELECT org_unit_id,org_unit_path FROM cc.org_units WHERE customer_id=$1 AND org_unit_id IN ('03ph8a2z1jones','03ph8a2z1district') ORDER BY org_unit_id",
              [customer],
            )
          ).rows.map((row) => [row.org_unit_id, row.org_unit_path]),
          [
            ['03ph8a2z1district', '/Schools/Jones'],
            ['03ph8a2z1jones', '/District Office'],
          ],
        );
        await publish(smithTree(), requester);
      },
    );

    // P8: the failed read (E8).
    await check(
      'P8: a failure stores the failure and the time only, the first failure starts at revision 0, and the next success clears it',
      async () => {
        // Preconditions: principals P8 as requester and P8 admin as platform administrator; revision 7 with 11 units; 0 expected rows.
        const actor = await principal('p8');
        await publish(smithTree(), actor);
        const admin = await platformAdmin('p8-admin');
        const refreshedText = async () =>
          (
            await sql(
              'SELECT refreshed_at::text AS at FROM cc.org_unit_hierarchy WHERE customer_id=$1',
              [customer],
            )
          ).rows[0].at;
        const scopePathCount = async () =>
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths',
            )
          ).rows[0].count;
        const refresh = (units, failure, correlation) =>
          answer(
            migrator,
            'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
            [
              admin,
              1,
              customer,
              generation,
              units === null ? null : JSON.stringify(units),
              failure,
              correlation,
            ],
          );

        // A first failure creates the hierarchy row with revision 0, unit count 0, and no
        // observation time.
        await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customer,
        ]);
        const firstCorrelation = randomUUID();
        const first = await refresh(null, 'network-failure', firstCorrelation);
        added.events.push(firstCorrelation);
        assert.equal(first.failure, 'network-failure');
        assert.equal(first.revision, 0);
        assert.equal(first.unitCount, 0);
        assert.equal(first.refreshedAt, null);
        const created = await hierarchy();
        assert.equal(created.revision, 0);
        assert.equal(created.unit_count, 0);
        assert.equal(created.refreshed_at, null);
        assert.notEqual(created.failed_at, null);

        // The next success clears the failure.
        const clearCorrelation = randomUUID();
        const cleared = await refresh(smithTree(), null, clearCorrelation);
        added.events.push(clearCorrelation);
        assert.equal(cleared.failure, null);
        assert.equal((await hierarchy()).failed_at, null);

        // A later failure keeps every field except failure and failed_at.
        const before = await hierarchy();
        const beforeRefreshed = await refreshedText();
        const units = await unitCount();
        const paths = await scopePathCount();
        const failureCorrelation = randomUUID();
        const failure = await refresh(
          null,
          'network-failure',
          failureCorrelation,
        );
        added.events.push(failureCorrelation);
        assert.equal(failure.failure, 'network-failure');
        assert.equal(failure.revision, before.revision);
        assert.equal(failure.unitCount, units);
        const stored = await hierarchy();
        assert.equal(stored.failure, 'network-failure');
        assert.notEqual(stored.failed_at, null);
        assert.equal(stored.revision, before.revision);
        assert.equal(stored.unit_count, units);
        assert.equal(await refreshedText(), beforeRefreshed);
        assert.equal(await unitCount(), units);
        assert.equal(await scopePathCount(), paths);

        const successCorrelation = randomUUID();
        const success = await refresh(smithTree(), null, successCorrelation);
        added.events.push(successCorrelation);
        assert.equal(success.failure, null);
        assert.equal((await hierarchy()).failed_at, null);
      },
    );

    // M1: the platform authority of both refresh functions.
    await check(
      'M1: both refresh functions refuse a caller without platform-users:manage, a disabled caller, and a stale version',
      async () => {
        // Preconditions: principals M1 plain, disabled, and stale with platform grants; revision 1 with 11 units.
        const plain = await principal('m1-plain');
        await grant(plain, 'devices:read');
        for (const admin of [plain])
          for (const call of [
            'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
            'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
          ]) {
            const values = call.includes('refresh_org_units')
              ? [
                  admin,
                  1,
                  customer,
                  generation,
                  JSON.stringify(smithTree()),
                  null,
                  randomUUID(),
                ]
              : [admin, 1, customer, generation];
            await rejects(answer(migrator, call, values), { code: '42501' });
          }
        const disabled = await platformAdmin('m1-disabled');
        await sql(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [disabled],
        );
        for (const call of [
          'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
          'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
        ]) {
          const values = call.includes('refresh_org_units')
            ? [
                disabled,
                1,
                customer,
                generation,
                JSON.stringify(smithTree()),
                null,
                randomUUID(),
              ]
            : [disabled, 1, customer, generation];
          await rejects(answer(migrator, call, values), { code: '42501' });
        }
        const stale = await platformAdmin('m1-stale');
        for (const call of [
          'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
          'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
        ]) {
          const values = call.includes('refresh_org_units')
            ? [
                stale,
                2,
                customer,
                generation,
                JSON.stringify(smithTree()),
                null,
                randomUUID(),
              ]
            : [stale, 2, customer, generation];
          await rejects(answer(migrator, call, values), { code: '42501' });
        }
      },
    );

    // M2: the authority check after the lock, in two sessions and through both refresh functions.
    await check(
      'M2: both refresh functions wait on the global access lock and then refuse a revoked caller, and both controls succeed',
      async () => {
        // Preconditions: platform administrator M2 actor, callers M2 refresh and M2 credential (platform-users:manage), control caller, and target; revision 1 to 2 with 11 units.
        const actor = await platformAdmin('m2-actor');
        const refreshCaller = await principal('m2-refresh-caller');
        await grant(refreshCaller, 'platform-users:manage');
        const credentialCaller = await principal('m2-credential-caller');
        await grant(credentialCaller, 'platform-users:manage');
        const controlCaller = await principal('m2-control-caller');
        await grant(controlCaller, 'platform-users:manage');
        const target = await principal('m2-target');
        await grant(target, 'platform-users:read');
        const holder = await connect('cc-migrator', 'cc-app');
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        // A wait on the global access lock names the advisory lock that the holder granted, and no
        // principal-row lock. pg_stat_activity hides the wait fields of another role, so pg_locks
        // supplies the evidence (R5).
        const waitForGlobalLock = async (pid) => {
          for (let attempt = 0; attempt < 200; attempt++) {
            const blocked = (
              await migrator.query(
                `SELECT EXISTS(
                  SELECT 1 FROM pg_locks waiting
                  JOIN pg_locks held ON held.locktype='advisory' AND held.granted
                    AND held.classid=waiting.classid AND held.objid=waiting.objid
                    AND held.objsubid=waiting.objsubid
                  WHERE waiting.pid=$1 AND waiting.locktype='advisory' AND NOT waiting.granted
                    AND held.pid=$2) AS blocked`,
                [pid, holderPid],
              )
            ).rows[0].blocked;
            if (blocked) return true;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return false;
        };
        const change = (targetId, targetVersion, enabled = true) =>
          holder.query(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb) AS result',
            [
              actor,
              1,
              targetId,
              targetVersion,
              enabled,
              '[]',
              randomUUID(),
              '[]',
            ],
          );
        const refresh = (principalId, correlation) =>
          runtime.query(
            'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
            [
              principalId,
              1,
              customer,
              generation,
              JSON.stringify(smithTree()),
              null,
              correlation,
            ],
          );
        const credential = (principalId) =>
          runtime.query(
            'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
            [principalId, 1, customer, generation],
          );
        let pending = null;
        try {
          // The revocation of each caller holds the lock, and each call waits on the advisory
          // lock, then refuses (M1, M2).
          for (const [label, caller] of [
            ['refresh', refreshCaller],
            ['credential', credentialCaller],
          ]) {
            const callerRow = await versionOf(caller);
            await holder.query('BEGIN');
            await change(caller, callerRow.permission_version);
            const callerPid = (
              await runtime.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            const correlation = randomUUID();
            pending =
              label === 'refresh'
                ? refresh(caller, correlation)
                : credential(caller);
            pending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(callerPid),
              true,
              `${label} waits on the advisory lock`,
            );
            await holder.query('COMMIT');
            await rejects(pending, { code: '42501' });
            pending = null;
            if (label === 'refresh') added.events.push(correlation);
          }
          // The controls: the change names another principal, and both calls succeed.
          for (const label of ['refresh', 'credential']) {
            const targetRow = await versionOf(target);
            await holder.query('BEGIN');
            // Each control writes a genuine change: the first enables the target, and the second
            // disables it, so the review never sees an unchanged principal.
            await change(
              target,
              targetRow.permission_version,
              label === 'refresh',
            );
            const controlPid = (
              await runtime.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            const correlation = randomUUID();
            pending =
              label === 'refresh'
                ? refresh(controlCaller, correlation)
                : credential(controlCaller);
            pending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(controlPid),
              true,
              `${label} control waits on the advisory lock`,
            );
            await holder.query('COMMIT');
            const succeeded = (await pending).rows[0].result;
            if (label === 'refresh') {
              assert.equal(succeeded.failure, null);
              added.events.push(correlation);
            } else {
              assert.equal(succeeded.generation, generation);
            }
            pending = null;
          }
        } finally {
          // Release the holder before awaiting a refused call, so a failed assertion cannot wait on
          // the lock that the open holder transaction owns (M2).
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await holder.end().catch(() => undefined);
          added.changes.push(
            ...(
              await sql(
                'SELECT id FROM cc.application_access_changes WHERE actor_id=$1',
                [actor],
              )
            ).rows.map((row) => row.id),
          );
          added.events.push(
            ...(
              await sql(
                'SELECT correlation_id FROM cc.security_events WHERE actor_id=$1',
                [actor],
              )
            ).rows.map((row) => row.correlation_id),
          );
        }
      },
    );

    // M3: the event of a manual refresh.
    await check(
      'M3: each manual refresh writes one org-units-refreshed row with the actor and the correlation',
      async () => {
        // Preconditions: platform administrator M3 admin; revision 2 to 3 with 11 units.
        const admin = await platformAdmin('m3-admin');
        await publish(smithTree(), admin);
        const successCorrelation = randomUUID();
        await answer(
          migrator,
          'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
          [
            admin,
            1,
            customer,
            generation,
            JSON.stringify(renamedTree('/Schools/Smith', '/Schools/smith')),
            null,
            successCorrelation,
          ],
        );
        const failureCorrelation = randomUUID();
        await answer(
          migrator,
          'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
          [admin, 1, customer, generation, null, 'quota', failureCorrelation],
        );
        for (const correlation of [successCorrelation, failureCorrelation]) {
          const rows = (
            await sql(
              "SELECT actor_id,resource_scope FROM cc.security_events WHERE event='org-units-refreshed' AND correlation_id=$1",
              [correlation],
            )
          ).rows;
          assert.equal(rows.length, 1);
          assert.equal(rows[0].actor_id, admin);
          assert.deepEqual(rows[0].resource_scope, { kind: 'platform' });
          added.events.push(correlation);
        }
      },
    );

    // M4: the credential generation (E10).
    await check(
      'M4: the credential function answers the envelope of the current generation and refuses an old generation',
      async () => {
        // Preconditions: platform administrator M4 admin; revision 3 with 11 units; 0 expected rows.
        const admin = await platformAdmin('m4-admin');
        const working = (
          await sql('SELECT * FROM cc.google_connection WHERE singleton')
        ).rows[0];
        const envelope = {
          format: 1,
          keyId: 'fixture-key',
          iv: 'AAAAAAAAAAAAAAAA',
          tag: 'AAAAAAAAAAAAAAAAAAAAAA',
          ciphertext: 'ZmFrZS1jaXBoZXJ0ZXh0',
        };
        const nextGeneration = (
          await sql(
            'SELECT COALESCE(MAX(generation),0)+1 AS generation FROM cc.google_credentials',
          )
        ).rows[0].generation;
        const credential = randomUUID();
        await sql(
          'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,$2,$3,$4,$5,$6)',
          [
            credential,
            nextGeneration,
            customer,
            JSON.stringify(envelope),
            '123456',
            'admin@example.org',
          ],
        );
        added.credentials.push(credential);
        try {
          await sql(
            'UPDATE cc.google_connection SET credential_id=$1,generation=$2,encryption_key_id=$3 WHERE singleton',
            [credential, nextGeneration, envelope.keyId],
          );
          const current = await answer(
            migrator,
            'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
            [admin, 1, customer, nextGeneration],
          );
          assert.deepEqual(current.envelope, envelope);
          assert.equal(current.credentialId, credential);
          assert.equal(current.generation, nextGeneration);
          await rejects(
            answer(
              migrator,
              'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
              [admin, 1, customer, generation],
            ),
            { code: 'P0001', detail: 'credential-changed' },
          );
        } finally {
          await restoreRow('google_connection', working, 'singleton', true);
        }
      },
    );

    // A1: the runtime role privileges (scope item 9).
    await check(
      'A1: the runtime role reads the three granted tables and is refused the private calls and every write',
      async () => {
        // Preconditions: the runtime role cc-app; revision 3 with 11 units.
        for (const table of [
          'org_units',
          'org_unit_hierarchy',
          'access_scope_paths',
        ])
          await runtime.query(`SELECT count(*) FROM cc.${table}`);
        await rejects(
          runtime.query('SELECT cc.publish_org_units($1,$2,$3,$4)', [
            customer,
            generation,
            '[]',
            randomUUID(),
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.recompute_access_scope($1::uuid[])', [[]]),
          { code: '42501' },
        );
        for (const table of tables)
          await rejects(
            runtime.query(`INSERT INTO cc.${table} DEFAULT VALUES`),
            {
              code: '42501',
            },
          );
      },
    );

    // A2: an unrelated role holds schema usage but no function privilege (R7).
    await check(
      'A2: an unrelated role with schema usage is refused by each runtime SECURITY DEFINER call',
      async () => {
        // Preconditions: principal A2 as a valid actor and the shipped generation value; the runtime role cc-app; revision 3; 0 expected rows.
        const actor = await principal('a2');
        const roleName = `cc-s1b1-outsider-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${roleName}"`,
          );
          await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${roleName}"`);
          outsider = await connect(roleName, 'cc-app');
          // The actor, the generation, and the lease inputs are valid, so only the missing function
          // privilege can refuse the call.
          for (const [signature, call, values] of [
            [
              'asset_coverage',
              'SELECT cc.asset_coverage($1,$2,$3) AS result',
              [actor, 1, 'devices:read'],
            ],
            [
              'asset_covers_domain',
              'SELECT cc.asset_covers_domain($1,$2,$3) AS result',
              [actor, 1, 'devices:read'],
            ],
            [
              'org_unit_refresh_credential',
              'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
              [actor, 1, customer, generation],
            ],
            [
              'refresh_org_units',
              'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
              [
                actor,
                1,
                customer,
                generation,
                JSON.stringify(smithTree()),
                null,
                randomUUID(),
              ],
            ],
          ]) {
            const denied = await rejects(outsider.query(call, values), {
              code: '42501',
            });
            assert.match(
              denied.message,
              new RegExp(`permission denied for function ${signature}`),
              signature,
            );
          }
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            // The GRANTs above create dependencies that DROP ROLE refuses (2BP01). Revoke exactly
            // those two fixture privileges, then drop without suppressing a cleanup failure (R10).
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM "${roleName}"`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM "${roleName}"`,
            );
            await adminSession.query(`DROP ROLE "${roleName}"`);
          }
          // The temporary login role must be absent before the container teardown (R10).
          const remaining = (
            await adminSession.query(
              'SELECT rolname FROM pg_roles WHERE rolname=$1',
              [roleName],
            )
          ).rowCount;
          assert.equal(remaining, 0, 'the temporary role remains');
          await close(adminSession);
        }
      },
    );

    // T1: the names of roles and collections.
    await check(
      'T1: role and collection names refuse a duplicate in another case, an empty name, and 101 code points',
      async () => {
        // Preconditions: no principal; 4 roles and 2 collections added by the check; 0 expected rows.
        const firstName = randomUUID();
        roles.push(firstName);
        await sql(
          "INSERT INTO cc.access_roles(role_id,name) VALUES($1,'T1 Name')",
          [firstName],
        );
        await rejects(
          sql(
            "INSERT INTO cc.access_roles(role_id,name) VALUES($1,'t1 name')",
            [randomUUID()],
          ),
          { code: '23505' },
        );
        await rejects(
          sql("INSERT INTO cc.access_roles(role_id,name) VALUES($1,'')", [
            randomUUID(),
          ]),
          { code: '23514' },
        );
        await rejects(
          sql('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
            randomUUID(),
            'a'.repeat(101),
          ]),
          { code: '23514' },
        );
        const longest = randomUUID();
        roles.push(longest);
        await sql('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          longest,
          'a'.repeat(100),
        ]);
        const firstCollection = randomUUID();
        collections.push(firstCollection);
        await sql(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [firstCollection, customer, 'T1 Collection'],
        );
        await rejects(
          sql(
            'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
            [randomUUID(), customer, 't1 collection'],
          ),
          { code: '23505' },
        );
        await rejects(
          sql(
            'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
            [randomUUID(), customer, ''],
          ),
          { code: '23514' },
        );
        await rejects(
          sql(
            'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
            [randomUUID(), customer, 'a'.repeat(101)],
          ),
          { code: '23514' },
        );
      },
    );

    // T2: the role actions.
    await check(
      'T2: a non-asset action and an action row of a built-in role are refused',
      async () => {
        // Preconditions: role T2 without actions and the Asset Super Admin seed; 0 expected rows.
        const ordinary = await roleOf('T2 Role', []);
        await rejects(
          sql(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [ordinary, 'platform-users:read'],
          ),
          { code: '22023' },
        );
        await rejects(
          sql(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [await builtinRole('asset-super-admin'), 'devices:read'],
          ),
          { code: '22023' },
        );
      },
    );

    // T3: the assignments and the restricted deletes (B19).
    await check(
      'T3: a null collection for an ordinary role, a collection for Asset Super Admin, a Platform Admin assignment, and a duplicate are refused, and assigned deletes are refused',
      async () => {
        // Preconditions: principals T3 and T3 super and role T3 (devices:read); 2 expected assignments.
        const ordinary = await roleOf('T3 Role', ['devices:read']);
        const actor = await principal('t3');
        await rejects(assignmentOf(actor, ordinary, null), { code: '22023' });
        const collection = await collectionOf('T3 Collection', [
          ['03ph8a2z1smith', false],
        ]);
        await rejects(
          assignmentOf(
            actor,
            await builtinRole('asset-super-admin'),
            collection,
          ),
          { code: '22023' },
        );
        // The Platform Admin rule is tested with a collection that an ordinary role accepts, so the
        // ordinary null-collection rule cannot hide it (T3).
        await rejects(
          assignmentOf(actor, await builtinRole('platform-admin'), collection),
          { code: '22023' },
        );
        await assignmentOf(actor, ordinary, collection);
        await rejects(assignmentOf(actor, ordinary, collection), {
          code: '23505',
        });
        // A duplicate Asset Super Admin assignment with a null collection is refused, so the unique
        // rule treats null collections as equal (T3, B19).
        const superActor = await principal('t3-super');
        await assignmentOf(
          superActor,
          await builtinRole('asset-super-admin'),
          null,
        );
        await rejects(
          assignmentOf(
            superActor,
            await builtinRole('asset-super-admin'),
            null,
          ),
          { code: '23505' },
        );
        await rejects(
          sql('DELETE FROM cc.access_roles WHERE role_id=$1', [ordinary]),
          { code: '23001' },
        );
        await rejects(
          sql('DELETE FROM cc.org_unit_collections WHERE collection_id=$1', [
            collection,
          ]),
          { code: '23001' },
        );
      },
    );

    // T4: the seed.
    await check(
      'T4: the migration leaves exactly the two built-in roles',
      async () => {
        // Preconditions: no principal; the migration seed only.
        const rows = (
          await sql(
            'SELECT name,builtin FROM cc.access_roles WHERE builtin IS NOT NULL ORDER BY builtin',
          )
        ).rows;
        assert.deepEqual(rows, [
          { name: 'Asset Super Admin', builtin: 'asset-super-admin' },
          { name: 'Platform Admin', builtin: 'platform-admin' },
        ]);
      },
    );

    // T5: the event list.
    await check(
      'T5: the four new events insert and drive-settings-changed of 017 still inserts',
      async () => {
        // Preconditions: no principal; 5 expected event rows.
        const correlation = randomUUID();
        for (const event of [
          'role-changed',
          'collection-changed',
          'assignment-changed',
          'org-units-refreshed',
        ])
          await sql(
            'INSERT INTO cc.security_events(id,event,correlation_id,resource_scope) VALUES($1,$2,$3,$4)',
            [
              randomUUID(),
              event,
              correlation,
              JSON.stringify({ kind: 'platform' }),
            ],
          );
        await sql(
          'INSERT INTO cc.security_events(id,event,correlation_id,resource_scope) VALUES($1,$2,$3,$4)',
          [
            randomUUID(),
            'drive-settings-changed',
            correlation,
            JSON.stringify({ kind: 'platform' }),
          ],
        );
        added.events.push(correlation);
      },
    );

    // K2: the catalog parity of the SQL rows and the contracts module.
    await check(
      'K2: the rows of cc.asset_actions equal ASSET_ACTIONS and the includes of the contracts module',
      async () => {
        // Preconditions: no principal; 14 expected catalog rows.
        const rows = (
          await sql(
            'SELECT action,includes,whole_domain FROM cc.asset_actions ORDER BY action',
          )
        ).rows;
        assert.deepEqual(
          rows.map((row) => row.action),
          [...ASSET_ACTIONS].sort(),
        );
        for (const row of rows) {
          assert.deepEqual(
            [...row.includes].sort(),
            [...assetActionIncludes[row.action]].sort(),
            `${row.action} includes`,
          );
          assert.equal(
            row.whole_domain,
            wholeDomainActions.includes(row.action),
            `${row.action} whole domain`,
          );
        }
      },
    );
    // C6: Audit card 6, the soft delete of access assignments and collection entries.
    await check(
      'C6 SD1: a stamped assignment grants no coverage, recompute skips it, and no scope path remains for it',
      async () => {
        // Preconditions: administrator C6 SD1 is a platform administrator; role C6 SD1 holds
        // devices:read; collections C6 SD1 Root (root with descendants) and C6 SD1 Smith (Smith)
        // exist; persons C6 SD1 Solo and C6 SD1 Paired hold assignments; hierarchy is at revision 1.
        const admin = await platformAdmin('c6-sd1-admin');
        await publish(smithTree(), admin);
        const roleId = await roleOf('C6 SD1 Role', ['devices:read']);
        const rootCollection = await collectionOf('C6 SD1 Root', [
          ['03ph8a2z1root', true],
        ]);
        const smithCollection = await collectionOf('C6 SD1 Smith', [
          ['03ph8a2z1smith', false],
        ]);
        const solo = await principal('c6-sd1-solo');
        const soloAssignment = await assignmentOf(solo, roleId, rootCollection);
        const paired = await principal('c6-sd1-paired');
        const pairedRoot = await assignmentOf(paired, roleId, rootCollection);
        const pairedSmith = await assignmentOf(paired, roleId, smithCollection);
        await recompute([solo, paired]);
        assert.equal(await coverage(solo, 'devices:read'), 'scoped');
        assert.equal(await coversDomain(solo, 'devices:read'), true);
        assert.equal(await coverage(paired, 'devices:read'), 'scoped');
        assert.equal(await coversDomain(paired, 'devices:read'), true);
        const soloBefore = await versionOf(solo);
        const pairedBefore = await versionOf(paired);
        const deletedSolo = await answer(
          runtime,
          'SELECT cc.delete_access_assignment($1,$2,$3,$4) AS result',
          [admin, 1, soloAssignment, randomUUID()],
        );
        assert.ok(deletedSolo.receiptId);
        const soloRow = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_assignments WHERE assignment_id=$1',
            [soloAssignment],
          )
        ).rows[0];
        assert.ok(
          soloRow?.deleted_at,
          'the removed assignment row is kept and stamped',
        );
        assert.equal(soloRow.deleted_by, admin);
        const soloAfter = await versionOf(solo);
        assert.equal(
          soloAfter.permission_version,
          soloBefore.permission_version + 1,
        );
        assert.equal(soloAfter.scope_revision, soloBefore.scope_revision + 1);
        assert.equal(
          await coverage(solo, 'devices:read', soloAfter.permission_version),
          null,
        );
        assert.equal(
          await coversDomain(
            solo,
            'devices:read',
            soloAfter.permission_version,
          ),
          false,
        );
        assert.deepEqual(await scopePaths(solo, 'devices:read'), []);
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE assignment_id=$1',
              [soloAssignment],
            )
          ).rows[0].count,
          0,
        );
        const deletedPaired = await answer(
          runtime,
          'SELECT cc.delete_access_assignment($1,$2,$3,$4) AS result',
          [admin, 1, pairedRoot, randomUUID()],
        );
        assert.ok(deletedPaired.receiptId);
        const pairedRow = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_assignments WHERE assignment_id=$1',
            [pairedRoot],
          )
        ).rows[0];
        assert.ok(
          pairedRow?.deleted_at,
          'the removed assignment row is kept and stamped',
        );
        assert.equal(pairedRow.deleted_by, admin);
        const pairedAfter = await versionOf(paired);
        assert.equal(
          pairedAfter.permission_version,
          pairedBefore.permission_version + 1,
        );
        assert.equal(
          await coverage(
            paired,
            'devices:read',
            pairedAfter.permission_version,
          ),
          'scoped',
        );
        assert.equal(
          await coversDomain(
            paired,
            'devices:read',
            pairedAfter.permission_version,
          ),
          false,
        );
        assert.deepEqual(
          (await scopePaths(paired, 'devices:read')).map((row) => [
            row.org_unit_path,
            row.assignment_id,
          ]),
          [['/Schools/Smith', pairedSmith]],
        );
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE assignment_id=$1',
              [pairedRoot],
            )
          ).rows[0].count,
          0,
        );
      },
    );
    await check(
      'C6 SD2: cc.publish_org_units writes no path into a stamped collection entry and updates a live collection entry',
      async () => {
        // Preconditions: administrator C6 SD2 is a platform administrator; live collection
        // C6 SD2 Live and stamped collection C6 SD2 Stamped hold Smith; hierarchy is at
        // revision 1.
        const admin = await platformAdmin('c6-sd2-admin');
        await publish(smithTree(), admin);
        const live = await collectionOf('C6 SD2 Live', [
          ['03ph8a2z1smith', false],
        ]);
        const stamped = await collectionOf('C6 SD2 Stamped', [
          ['03ph8a2z1smith', false],
        ]);
        const deleted = await answer(
          runtime,
          'SELECT cc.delete_org_unit_collection($1,$2,$3,$4,$5) AS result',
          [admin, 1, stamped, 1, randomUUID()],
        );
        assert.ok(deleted.receiptId);
        const row = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.org_unit_collections WHERE collection_id=$1',
            [stamped],
          )
        ).rows[0];
        assert.ok(
          row?.deleted_at,
          'the removed collection row is kept and stamped',
        );
        assert.equal(row.deleted_by, admin);
        assert.deepEqual(
          (
            await sql(
              'SELECT org_unit_id,last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
              [stamped],
            )
          ).rows,
          [
            {
              org_unit_id: '03ph8a2z1smith',
              last_known_path: '/Schools/Smith',
            },
          ],
        );
        await publish(
          renamedTree('/Schools/Smith', '/Schools/Smith Moved'),
          admin,
        );
        assert.deepEqual(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
              [stamped],
            )
          ).rows,
          [{ last_known_path: '/Schools/Smith' }],
        );
        assert.deepEqual(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
              [live],
            )
          ).rows,
          [{ last_known_path: '/Schools/Smith Moved' }],
        );
        await publish(smithTree(), admin);
      },
    );

    // C8: Audit card 8, the soft delete of OrgUnits.
    await check(
      'C8 SD1: the unit list and the collection list skip a stamped unit, and its collection entry keeps its last known path',
      async () => {
        const admin = await platformAdmin('c8-sd1-admin');
        await publish(smithTree(), admin);
        const collection = await collectionOf('C8 SD1 Smith', [
          ['03ph8a2z1smith', false],
        ]);
        // A stale saved path makes the read of a stamped entry distinguishable from its row path.
        await sql(
          `UPDATE cc.org_unit_collection_entries SET last_known_path='/Schools/Smith Saved'
            WHERE collection_id=$1 AND org_unit_id='03ph8a2z1smith'`,
          [collection],
        );
        const unitsBefore = parseAccessUnits(
          (await runtime.query(ACCESS_UNITS_SQL, [customer])).rows[0]?.units,
        );
        assert.equal(
          unitsBefore.some((unit) => unit.orgUnitId === '03ph8a2z1smith'),
          true,
          'the live unit is on the unit list',
        );
        const omitted = new Set([
          '03ph8a2z1smith',
          '03ph8a2z1students',
          '03ph8a2z1staff',
          '03gen1a',
          '03gen1b',
          '03gen1c',
        ]);
        const listing = smithTree().filter(
          (unit) => !omitted.has(unit.orgUnitId),
        );
        await publish(listing, admin);
        const rows = (
          await sql(
            `SELECT org_unit_id,org_unit_path,removed_at IS NOT NULL AS stamped
              FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[])
              ORDER BY org_unit_id`,
            [customer, [...omitted]],
          )
        ).rows;
        assert.equal(
          rows.length,
          omitted.size,
          'the omitted units keep their rows',
        );
        for (const row of rows) assert.equal(row.stamped, true);
        assert.equal(
          rows.find((row) => row.org_unit_id === '03ph8a2z1smith')
            .org_unit_path,
          '/Schools/Smith',
          'the stamped unit keeps its path',
        );
        const unitsAfter = parseAccessUnits(
          (await runtime.query(ACCESS_UNITS_SQL, [customer])).rows[0]?.units,
        );
        assert.equal(
          unitsAfter.some((unit) => unit.orgUnitId === '03ph8a2z1smith'),
          false,
          'the unit list skips the stamped unit',
        );
        assert.equal(
          unitsAfter.length,
          listing.length,
          'the unit list holds the live units only',
        );
        const items = (await runtime.query(ACCESS_COLLECTIONS_SQL)).rows[0]
          ?.items;
        const item = items.find((entry) => entry.collectionId === collection);
        assert.equal(item?.entryCount, 1);
        assert.equal(
          item?.missingCount,
          1,
          'the collection list counts the stamped unit as missing',
        );
        const details = (await runtime.query(ACCESS_COLLECTION_DETAILS_SQL))
          .rows;
        const detail = details.find((row) => row.collection_id === collection);
        assert.deepEqual(detail?.paths, ['/Schools/Smith Saved']);
        assert.equal(detail?.device_count, 0);
        assert.equal(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
              [collection],
            )
          ).rows[0].last_known_path,
          '/Schools/Smith Saved',
          'a publish leaves the stamped entry path unchanged',
        );
        // A save that keeps the stamped entry also keeps its last known path.
        const saved = await answer(
          runtime,
          'SELECT cc.save_org_unit_collection($1,$2,$3,$4,$5,$6,$7) AS result',
          [
            admin,
            1,
            collection,
            1,
            'C8 SD1 Smith',
            JSON.stringify([
              { orgUnitId: '03ph8a2z1smith', includeDescendants: false },
            ]),
            randomUUID(),
          ],
        );
        assert.equal(saved.collection.revision, 2);
        assert.equal(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1',
              [collection],
            )
          ).rows[0].last_known_path,
          '/Schools/Smith Saved',
          'a save leaves the stamped entry path unchanged',
        );
        await publish(smithTree(), admin);
      },
    );

    await check(
      'C8 SD2: a stamped unit and its subtree give no scope path',
      async () => {
        const admin = await platformAdmin('c8-sd2-admin');
        await publish(smithTree(), admin);
        const roleId = await roleOf('C8 SD2 Role', ['devices:read']);
        const collection = await collectionOf('C8 SD2 Root', [
          ['03ph8a2z1root', true],
        ]);
        const holder = await principal('c8-sd2-holder');
        await assignmentOf(holder, roleId, collection);
        await recompute([holder]);
        assert.equal(await coverage(holder, 'devices:read'), 'scoped');
        const before = await scopePaths(holder, 'devices:read');
        assert.equal(
          before.some((row) => row.org_unit_path === '/Schools/Smith'),
          true,
        );
        assert.equal(
          before.some(
            (row) => row.org_unit_path === '/Schools/Smith/Students/1A/1B/1C',
          ),
          true,
        );
        const omitted = new Set([
          '03ph8a2z1smith',
          '03ph8a2z1students',
          '03ph8a2z1staff',
          '03gen1a',
          '03gen1b',
          '03gen1c',
        ]);
        const listing = smithTree().filter(
          (unit) => !omitted.has(unit.orgUnitId),
        );
        const beforeHierarchy = await hierarchy();
        await publish(listing, admin);
        const afterHierarchy = await hierarchy();
        assert.equal(
          afterHierarchy.revision,
          beforeHierarchy.revision + 1,
          'the omitted subtree steps the hierarchy revision once',
        );
        const after = await scopePaths(holder, 'devices:read');
        assert.equal(
          after.some(
            (row) =>
              row.org_unit_path === '/Schools/Smith' ||
              row.org_unit_path.startsWith('/Schools/Smith/'),
          ),
          false,
          'the stamped unit and its subtree give no scope path',
        );
        assert.equal(
          after.some((row) => row.org_unit_path === '/Schools/Jones'),
          true,
          'a live sibling keeps its scope path',
        );
        const stamped = (
          await sql(
            `SELECT removed_at IS NOT NULL AS stamped FROM cc.org_units
              WHERE customer_id=$1 AND org_unit_id='03ph8a2z1smith'`,
            [customer],
          )
        ).rows[0];
        assert.equal(stamped?.stamped, true);
        await publish(smithTree(), admin);
      },
    );

    await check(
      'C8 SD3: cc.asset_covers_domain ignores a stamped root',
      async () => {
        const admin = await platformAdmin('c8-sd3-admin');
        await publish(smithTree(), admin);
        const roleId = await roleOf('C8 SD3 Role', ['devices:read']);
        const holder = await principal('c8-sd3-holder');
        const oldRootCollection = await collectionOf('C8 SD3 Old Root', [
          ['03ph8a2z1root', true],
        ]);
        await assignmentOf(holder, roleId, oldRootCollection);
        await recompute([holder]);
        assert.equal(await coverage(holder, 'devices:read'), 'scoped');
        assert.equal(
          await coversDomain(holder, 'devices:read'),
          true,
          'the live root is covered',
        );
        const newRoot = {
          orgUnitId: '03genc8root',
          name: 'New root',
          orgUnitPath: '/',
          parentOrgUnitId: null,
        };
        await publish([newRoot], admin);
        const oldRoot = (
          await sql(
            `SELECT removed_at IS NOT NULL AS stamped FROM cc.org_units
              WHERE customer_id=$1 AND org_unit_id='03ph8a2z1root'`,
            [customer],
          )
        ).rows[0];
        assert.equal(
          oldRoot?.stamped,
          true,
          'the replaced root keeps its row with removed_at',
        );
        const liveRoot = (
          await sql(
            `SELECT removed_at IS NULL AS live FROM cc.org_units
              WHERE customer_id=$1 AND org_unit_id='03genc8root'`,
            [customer],
          )
        ).rows[0];
        assert.equal(liveRoot?.live, true);
        assert.equal(
          await coversDomain(holder, 'devices:read'),
          false,
          'cc.asset_covers_domain ignores the stamped root',
        );
        const newRootCollection = await collectionOf('C8 SD3 New Root', [
          ['03genc8root', true],
        ]);
        await assignmentOf(holder, roleId, newRootCollection);
        await recompute([holder]);
        assert.equal(
          await coversDomain(holder, 'devices:read'),
          true,
          'the live root counts as the domain root',
        );
        await publish(smithTree(), admin);
      },
    );
  } finally {
    // The checks delete the rows they add and restore the rows they change.
    await clearAccessRows(sql, { principals, roles, collections });
    await sql(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    for (const change of added.changes)
      await sql('DELETE FROM cc.application_access_changes WHERE id=$1', [
        change,
      ]);
    for (const job of added.jobs) await clearJobs(sql, 'job_id=$1', [job]);
    for (const credential of added.credentials)
      await sql('DELETE FROM cc.google_credentials WHERE id=$1', [credential]);
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    await restoreRow('device_sync_state', saved.device);
    await restoreRow('user_sync_state', saved.user);
    await restoreRow('google_connection', saved.connection, 'singleton', true);
  }

  if (failures.length) throw new Error(`access scope: ${failures.join(' | ')}`);
  return results;
}

/** The units of baseline section 8 with example IDs, plus one generated three-level chain. */
const UNITS = [
  {
    orgUnitId: '03ph8a2z1root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: '03ph8a2z1district',
    name: 'District Office',
    orgUnitPath: '/District Office',
    parentOrgUnitId: '03ph8a2z1root',
  },
  {
    orgUnitId: '03ph8a2z1schools',
    name: 'Schools',
    orgUnitPath: '/Schools',
    parentOrgUnitId: '03ph8a2z1root',
  },
  {
    orgUnitId: '03ph8a2z1smith',
    name: 'Smith',
    orgUnitPath: '/Schools/Smith',
    parentOrgUnitId: '03ph8a2z1schools',
  },
  {
    orgUnitId: '03ph8a2z1students',
    name: 'Students',
    orgUnitPath: '/Schools/Smith/Students',
    parentOrgUnitId: '03ph8a2z1smith',
  },
  {
    orgUnitId: '03ph8a2z1staff',
    name: 'Staff',
    orgUnitPath: '/Schools/Smith/Staff',
    parentOrgUnitId: '03ph8a2z1smith',
  },
  {
    orgUnitId: '03gen1a',
    name: 'Grade 1A',
    orgUnitPath: '/Schools/Smith/Students/1A',
    parentOrgUnitId: '03ph8a2z1students',
  },
  {
    orgUnitId: '03gen1b',
    name: 'Grade 1B',
    orgUnitPath: '/Schools/Smith/Students/1A/1B',
    parentOrgUnitId: '03gen1a',
  },
  {
    orgUnitId: '03gen1c',
    name: 'Grade 1C',
    orgUnitPath: '/Schools/Smith/Students/1A/1B/1C',
    parentOrgUnitId: '03gen1b',
  },
  {
    orgUnitId: '03ph8a2z1jones',
    name: 'Jones',
    orgUnitPath: '/Schools/Jones',
    parentOrgUnitId: '03ph8a2z1schools',
  },
  {
    orgUnitId: '03ph8a2z1jstudents',
    name: 'Jones Students',
    orgUnitPath: '/Schools/Jones/Students',
    parentOrgUnitId: '03ph8a2z1jones',
  },
];
