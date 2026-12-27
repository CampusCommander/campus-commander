import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  jobConfigPath,
} from '@campus/job-files';
import { deviceJobTypes } from '../../worker/src/device-job-types.ts';
import { exportJobTypes } from '../../worker/src/device-export-steps.ts';
import { importApplyJobType } from '../../worker/src/device-import-apply-steps.ts';
import { userAccountJobTypes } from '../../worker/src/user-account-job-types.ts';
import { userAttributeJobTypes } from '../../worker/src/user-attribute-job-types.ts';
import { userExportJobTypes } from '../../worker/src/user-export-steps.ts';
import { userImportApplyJobTypes } from '../../worker/src/user-import-apply-job-types.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * S1-B5: the access routes of S1 design 3.8 and 3.10 read and write through PostgreSQL as the
 * runtime role. Each check states its preconditions first, and the suite deletes every row that
 * it adds and restores each row that it changes.
 *
 * The service module carries Nest decorators. Transform only those modules, as
 * `device-actions.integration.mjs` does. Every other module keeps the default loader.
 */
const decorator = /(^|\n)\s*@[A-Z][A-Za-z]*\(/;
registerHooks({
  load(url, context, nextLoad) {
    if (
      url.startsWith('file:') &&
      url.endsWith('.ts') &&
      !url.includes('/node_modules/')
    ) {
      const file = fileURLToPath(url);
      const source = readFileSync(file, 'utf8');
      if (decorator.test(source)) {
        const transformed = transformSync(source, {
          loader: 'ts',
          format: 'esm',
          target: 'node24',
          sourcefile: file,
          tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
        });
        return {
          format: 'module',
          source: transformed.code,
          shortCircuit: true,
        };
      }
    }
    return nextLoad(url, context);
  },
});

const load = async () => {
  const module = (path) =>
    import(pathToFileURL(resolve(process.cwd(), path)).href);
  const service = await module('api/src/app/access/access.service.ts');
  const counts = await module('api/src/app/access/running-job-counts.ts');
  return {
    AccessService: service.AccessService,
    RunningJobCounts: counts.RunningJobCounts,
    RUNNING_JOB_ITEM_ACTIONS: counts.RUNNING_JOB_ITEM_ACTIONS,
  };
};

/** The catalog order and its size, from OU design 7.2. */
const CATALOG = [
  'devices:read',
  'devices:write',
  'devices:deprovision',
  'devices:bulk-actions',
  'devices:commands',
  'devices:wipe',
  'devices:status',
  'devices:export',
  'users:read',
  'users:schema-manage',
  'users:write',
  'users:bulk-actions',
  'users:reset-password',
  'users:export',
  'jobs:read',
  'jobs:manage',
];

export async function qualifyAccessRoutes({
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
  const roles = [];
  const collections = [];
  const assignments = [];
  const correlations = [];
  // Every device row that the C and P fixture adds (S1-B5a Scope item 5).
  const devices = [];
  const users = [];
  const jobIds = [];
  let artifactDirectory;
  const saved = {
    connection,
    units: (
      await migrator.query('SELECT * FROM cc.org_units WHERE customer_id=$1', [
        customer,
      ])
    ).rows,
    hierarchy:
      (
        await migrator.query(
          'SELECT * FROM cc.org_unit_hierarchy WHERE customer_id=$1',
          [customer],
        )
      ).rows[0] ?? null,
    entries: (
      await migrator.query(
        `SELECT e.collection_id,e.org_unit_id,e.last_known_path
          FROM cc.org_unit_collection_entries e
          JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id
          WHERE c.customer_id=$1`,
        [customer],
      )
    ).rows,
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
      const cause = error?.cause?.message
        ? ` (cause: ${error.cause.message})`
        : '';
      results.push(`${name}: FAIL ${error.message}${cause}`);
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
      if (expected.message && !expected.message.test(error.message))
        throw new Error(
          `message ${error.message} does not match ${expected.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };
  const expectHttp = async (promise, status) => {
    try {
      await promise;
    } catch (error) {
      const actual =
        typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
      if (actual !== status)
        throw new Error(
          `status ${actual} instead of ${status}: ${error?.message}`,
        );
      return {
        status: actual,
        body:
          typeof error.getResponse === 'function' ? error.getResponse() : null,
      };
    }
    throw new Error(`expected HTTP ${status}`);
  };
  const count = async (table, where = '', values = []) =>
    (
      await sql(
        `SELECT count(*)::int AS count FROM cc.${table} ${where}`,
        values,
      )
    ).rows[0].count;

  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b5-${label}-${randomUUID()}`, `S1B5 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const grant = async (principalId, action) => {
    await sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(platform)],
    );
  };
  const platformAdmin = async (label, options) => {
    const id = await principal(label, options);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions) await grant(id, action);
    return id;
  };
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  const sessionOf = async (principalId) => {
    const row = (
      await sql(
        'SELECT display_name,permission_version FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
    return {
      identity: {
        id: principalId,
        displayName: row.display_name,
        permissions: ['identity:read'],
        permissionVersion: row.permission_version,
        grants: [],
        preferences: { theme: 'system', navigationCollapsed: false },
      },
      expiresAt: '2026-12-01T13:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    };
  };
  // The card requires the definitions through the S1-B4 save functions (Scope item 9). Each helper
  // runs the real service as the platform administrator, records the new row for cleanup, and
  // keeps its correlation for the receipt and event cleanup.
  const correlation = () => {
    const id = randomUUID();
    correlations.push(id);
    return id;
  };
  const roleOf = async (name, actions) => {
    const created = await service.createRole(
      await sessionOf(admin),
      { name, permissions: actions },
      correlation(),
    );
    roles.push(created.role.roleId);
    return created.role.roleId;
  };
  const collectionOf = async (name, entries) => {
    const created = await service.createCollection(
      await sessionOf(admin),
      { name, entries },
      correlation(),
    );
    collections.push(created.collection.collectionId);
    return created.collection.collectionId;
  };
  const assignmentOf = async (principalId, roleId, collectionId) => {
    const created = await service.createAssignment(
      await sessionOf(admin),
      { principalId, roleId, collectionId },
      correlation(),
    );
    assignments.push(created.assignment.assignmentId);
    return created.assignment.assignmentId;
  };
  const publish = async (units, requester) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      generation,
      JSON.stringify(units),
      requester,
    ]);
  const recompute = (ids) =>
    sql('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const unit = (orgUnitId, name, orgUnitPath, parentOrgUnitId) => ({
    orgUnitId,
    name,
    orgUnitPath,
    parentOrgUnitId,
  });
  const entry = (orgUnitId, includeDescendants = false) => ({
    orgUnitId,
    includeDescendants,
  });
  const connectionCall = (actor, version, action) =>
    answer(runtime, 'SELECT cc.access_connection($1,$2,$3) AS result', [
      actor,
      version,
      action,
    ]);

  const { AccessService, RunningJobCounts, RUNNING_JOB_ITEM_ACTIONS } =
    await load();
  const runningJobCounts = new RunningJobCounts(
    (text, values = []) => runtime.query(text, values),
    () => createJobFileStore({ location: artifactDirectory }),
  );
  const service = new AccessService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: (text, values = []) => runtime.query(text, values),
      },
    },
    undefined,
    runningJobCounts,
  );

  const reader = await principal('reader');
  await grant(reader, 'platform-users:read');
  const nobody = await principal('nobody');
  const admin = await platformAdmin('admin');
  let outsiderName = null;
  let outsiderCreated = false;
  // The suite publishes its own small tree, because a fresh database holds no unit after the
  // earlier suites restore their own empty state. Cleanup restores the saved tree.
  const ROOT = unit('03s1b5root', 'example.org', '/', null);
  const A = unit('03s1b5a', 'A', '/S1B5/A', ROOT.orgUnitId);
  const AB = unit('03s1b5ab', 'B', '/S1B5/A/B', A.orgUnitId);
  const C = unit('03s1b5c', 'C', '/S1B5/C', ROOT.orgUnitId);
  const TREE = [ROOT, A, AB, C];
  await publish(TREE, admin);

  try {
    await check('D1 connection authority', async () => {
      const readVersion = (await versionOf(reader)).permission_version;
      const adminVersion = (await versionOf(admin)).permission_version;
      // The read action answers the connection; the manage action answers it too.
      assert.deepEqual(
        await connectionCall(reader, readVersion, 'platform-users:read'),
        { customerId: customer, generation, active: true },
      );
      assert.deepEqual(
        await connectionCall(admin, adminVersion, 'platform-users:manage'),
        { customerId: customer, generation, active: true },
      );
      // A caller without the action, a disabled caller, and a stale version answer 42501.
      await rejects(connectionCall(nobody, 1, 'platform-users:read'), {
        code: '42501',
      });
      const disabled = await platformAdmin('disabled', { enabled: false });
      await rejects(
        connectionCall(
          disabled,
          (await versionOf(disabled)).permission_version,
          'platform-users:read',
        ),
        { code: '42501' },
      );
      const stale = await principal('stale');
      await grant(stale, 'platform-users:read');
      const bumped = (await versionOf(stale)).permission_version;
      await sql(
        'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
        [stale],
      );
      await rejects(connectionCall(stale, bumped, 'platform-users:read'), {
        code: '42501',
      });
      // An action outside the two platform-users actions answers 22023.
      await rejects(connectionCall(admin, adminVersion, 'devices:read'), {
        code: '22023',
      });
    });

    await check('D2 connection privileges', async () => {
      // The runtime role executes the function, and the answer holds no credential field.
      const value = await connectionCall(
        reader,
        (await versionOf(reader)).permission_version,
        'platform-users:read',
      );
      assert.deepEqual(Object.keys(value).sort(), [
        'active',
        'customerId',
        'generation',
      ]);
      assert.equal(role, 'cc-app');
      // A role with schema usage but no function grant is refused.
      outsiderName = `cc-s1b5-outsider-${randomUUID().slice(0, 8)}`;
      const adminSession = await connect('postgres', 'cc-app');
      let outsider;
      try {
        await adminSession.query(
          `CREATE ROLE "${outsiderName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
        );
        outsiderCreated = true;
        await adminSession.query(
          `GRANT CONNECT ON DATABASE "cc-app" TO "${outsiderName}"`,
        );
        await adminSession.query(
          `GRANT USAGE ON SCHEMA cc TO "${outsiderName}"`,
        );
        outsider = await connect(outsiderName, 'cc-app');
        const denied = await rejects(
          answer(outsider, 'SELECT cc.access_connection($1,$2,$3) AS result', [
            reader,
            1,
            'platform-users:read',
          ]),
          {
            code: '42501',
            message: /permission denied for function access_connection/,
          },
        );
        assert.match(denied.message, /access_connection/);
      } finally {
        if (outsider !== undefined) await close(outsider);
      }
    });

    await check('D3 runtime reads', async () => {
      // Every read route answers through the runtime role. This proves that no read needs a
      // grant beyond S1-B1, S1-B4, and index.mjs:202-209.
      const session = await sessionOf(admin);
      const unitId = A.orgUnitId;
      const roleId = await roleOf('S1B5 Runtime Reader', ['devices:read']);
      const collectionId = await collectionOf('S1B5 Runtime Collection', [
        entry(unitId, true),
      ]);
      await assignmentOf(reader, roleId, collectionId);
      await recompute([reader]);

      assert.ok((await service.me(session)).scopeRevision >= 1);
      assert.equal(service.permissions().areas.length, 3);
      assert.ok((await service.roles()).items.length >= 2);
      const detail = await service.role(roleId);
      assert.deepEqual(detail.permissions, ['devices:read']);
      assert.ok((await service.collections()).items.length >= 1);
      assert.equal(
        (await service.collection(collectionId)).collectionId,
        collectionId,
      );
      assert.ok(
        (await service.assignments({ limit: 100, offset: 0 })).total >= 1,
      );
      const units = await service.orgUnits(session);
      assert.equal(units.units.length, TREE.length);
      assert.equal(units.hierarchy?.unitCount, TREE.length);
    });

    await check('D4 role list', async () => {
      const session = await sessionOf(admin);
      // The ordering fixtures discriminate the built-in-first term: one ordinary name sorts before
      // both built-in names, and three ordinary names force a real name order. Deleting the term
      // puts `Aardvark S1B5` first and the built-in assertion fails.
      await roleOf('Aardvark S1B5', ['devices:read']);
      await roleOf('Mango S1B5', ['devices:read']);
      await roleOf('Zebra S1B5', ['devices:read']);
      const before = await service.roles();
      // Built-in roles first, then every other role by name without letter case.
      const ordinary = before.items.filter((item) => item.builtin === null);
      const builtins = before.items.filter((item) => item.builtin !== null);
      assert.deepEqual(
        before.items.slice(0, builtins.length),
        builtins,
        'built-in roles come first',
      );
      assert.ok(ordinary.length >= 4);
      assert.ok(
        ['Aardvark S1B5', 'Mango S1B5', 'Zebra S1B5'].every((name) =>
          ordinary.some((item) => item.name === name),
        ),
        'the ordering fixtures exist',
      );
      assert.ok(
        ordinary.some(
          (item) => item.name.toLowerCase() < builtins[0].name.toLowerCase(),
        ),
        'an ordinary name sorts before every built-in name',
      );
      const names = ordinary.map((item) => item.name.toLowerCase());
      assert.deepEqual(names, [...names].sort());
      // A built-in role counts the catalog.
      for (const builtin of builtins)
        assert.equal(builtin.permissionCount, CATALOG.length, builtin.name);
      // The Platform Admin count equals the enabled full platform administrators.
      const fullAdmins = async () =>
        (
          await sql(
            `SELECT count(*)::int AS count FROM cc.application_principals p WHERE p.enabled AND NOT EXISTS(
              SELECT 1 FROM cc.application_actions a WHERE NOT EXISTS(
                SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p.id AND
                  g.action=a.action AND g.scope='{"kind":"platform"}'::jsonb))`,
          )
        ).rows[0].count;
      const platformAdminRole = before.items.find(
        (item) => item.builtin === 'platform-admin',
      );
      assert.ok(platformAdminRole);
      assert.equal(platformAdminRole.assignmentCount, await fullAdmins());
      // A disabled full administrator is not counted; an enabled one is.
      await platformAdmin('counted');
      await platformAdmin('not-counted', { enabled: false });
      const after = await service.roles();
      assert.equal(
        after.items.find((item) => item.builtin === 'platform-admin')
          .assignmentCount,
        await fullAdmins(),
      );
    });

    await check('D5 collection reads', async () => {
      // The definition comes from the real create, so every entry names a current unit. The
      // missing entries then come from a real publish that removes their units (Scope item 9).
      const collectionId = await collectionOf('S1B5 Missing', [
        entry(A.orgUnitId, true),
        entry(AB.orgUnitId, false),
        entry(C.orgUnitId, false),
      ]);
      // A present entry counts its subtree; a leaf entry counts itself.
      const before = await service.collection(collectionId);
      const byId = (answer) =>
        Object.fromEntries(
          answer.entries.map((item) => [item.orgUnitId, item]),
        );
      assert.equal(byId(before)[A.orgUnitId].coveredUnitCount, 2);
      assert.equal(byId(before)[AB.orgUnitId].coveredUnitCount, 1);
      assert.equal(byId(before)[C.orgUnitId].coveredUnitCount, 1);
      assert.equal(byId(before)[AB.orgUnitId].missing, false);
      // A unit deleted through cc.publish_org_units raises missingCount and clears the path.
      await publish([ROOT, C], admin);
      const list = await service.collections();
      const item = list.items.find((row) => row.collectionId === collectionId);
      assert.equal(item.missingCount, 2);
      const after = await service.collection(collectionId);
      const deleted = byId(after)[A.orgUnitId];
      assert.equal(deleted.missing, true);
      assert.equal(deleted.orgUnitPath, null);
      assert.equal(deleted.lastKnownPath, '/S1B5/A');
      assert.equal(deleted.coveredUnitCount, 0);
      // The second removed entry answers as the first does.
      assert.equal(byId(after)[AB.orgUnitId].missing, true);
      assert.equal(byId(after)[AB.orgUnitId].lastKnownPath, '/S1B5/A/B');
      assert.equal(byId(after)[AB.orgUnitId].coveredUnitCount, 0);
      // Restore the tree for the later checks and the cleanup's saved rows.
      await publish(TREE, admin);
      await recompute([reader]);
    });

    await check('D6 assignment page', async () => {
      const session = await sessionOf(admin);
      const page = await service.assignments({ limit: 100, offset: 0 });
      // The full platform administrator answers one read-only row.
      const platformRow = page.items.find(
        (row) => row.principal.id === admin && row.source === 'platform-users',
      );
      assert.ok(platformRow);
      assert.equal(platformRow.assignmentId, null);
      assert.equal(platformRow.role.builtin, 'platform-admin');
      assert.equal(platformRow.collection, null);
      // The scoped assignment answers one row of the other kind.
      const assignmentId = assignments.at(-1);
      const assignmentRow = page.items.find(
        (row) => row.assignmentId === assignmentId,
      );
      assert.ok(assignmentRow);
      assert.equal(assignmentRow.source, 'assignment');
      assert.equal(assignmentRow.collection.name, 'S1B5 Runtime Collection');
      assert.equal(page.total, page.items.length);
      // The filter holds for both kinds: a full administrator without an assignment.
      const filtered = await service.assignments({
        principalId: admin,
        limit: 100,
        offset: 0,
      });
      assert.ok(filtered.items.every((row) => row.principal.id === admin));
      assert.equal(filtered.total, 1);
      // The page applies offset and limit after the sort.
      const first = await service.assignments({ limit: 1, offset: 0 });
      const second = await service.assignments({ limit: 1, offset: 1 });
      assert.equal(first.total, page.total);
      assert.equal(second.total, page.total);
      assert.notDeepEqual(first.items, second.items);
      assert.deepEqual(first.items[0], page.items[0]);
      assert.deepEqual(second.items[0], page.items[1]);
      assert.equal(session.identity.id, admin);
    });

    await check('D7 me', async () => {
      // A scoped person answers the coverage entry, the scope revision, and the names.
      const scoped = await sessionOf(reader);
      const me = await service.me(scoped);
      assert.deepEqual(me.assetCoverage, [
        { action: 'devices:read', coverage: 'scoped' },
      ]);
      assert.equal(me.scopeRevision, (await versionOf(reader)).scope_revision);
      assert.deepEqual(me.assignments, [
        {
          roleName: 'S1B5 Runtime Reader',
          collectionName: 'S1B5 Runtime Collection',
        },
      ]);
      // A person with the full platform grant set answers every action and no assignment row.
      const full = await service.me(await sessionOf(admin));
      assert.deepEqual(
        full.assetCoverage.map((row) => row.action),
        CATALOG,
      );
      assert.ok(full.assetCoverage.every((row) => row.coverage === 'all'));
      assert.deepEqual(full.assignments, []);
      // A person without coverage answers no entry.
      const none = await service.me(await sessionOf(nobody));
      assert.deepEqual(none.assetCoverage, []);
      assert.deepEqual(none.assignments, []);
    });

    await check('D8 saves through PostgreSQL', async () => {
      const session = await sessionOf(admin);
      const correlation = () => {
        const id = randomUUID();
        correlations.push(id);
        return id;
      };
      // Role: create, save, and a refused delete while one assignment holds it.
      const createdRole = await service.createRole(
        session,
        {
          name: `S1B5 Created ${randomUUID().slice(0, 8)}`,
          permissions: ['devices:read'],
        },
        correlation(),
      );
      roles.push(createdRole.role.roleId);
      assert.equal(createdRole.role.revision, 1);
      const savedRole = await service.saveRole(
        session,
        createdRole.role.roleId,
        {
          expectedRevision: 1,
          name: 'S1B5 Saved Role',
          permissions: [
            'jobs:read',
            'users:export',
            'users:reset-password',
            'users:bulk-actions',
            'devices:write',
            'devices:read',
          ],
        },
        correlation(),
      );
      assert.equal(savedRole.role.revision, 2);
      assert.deepEqual(savedRole.role.permissions, [
        'devices:read',
        'devices:write',
        'users:bulk-actions',
        'users:reset-password',
        'users:export',
        'jobs:read',
      ]);
      // Collection: create, save, and delete.
      const unitId = (
        await sql(
          'SELECT org_unit_id FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_path LIMIT 1',
          [customer],
        )
      ).rows[0].org_unit_id;
      const createdCollection = await service.createCollection(
        session,
        { name: 'S1B5 Created Collection', entries: [entry(unitId)] },
        correlation(),
      );
      collections.push(createdCollection.collection.collectionId);
      assert.equal(createdCollection.collection.revision, 1);
      const savedCollection = await service.saveCollection(
        session,
        createdCollection.collection.collectionId,
        {
          expectedRevision: 1,
          name: 'S1B5 Saved Collection',
          entries: [entry(unitId, true)],
        },
        correlation(),
      );
      assert.equal(savedCollection.collection.revision, 2);
      // Assignment: create, then a role delete that answers 409 in-use with the real HINT.
      const createdAssignment = await service.createAssignment(
        session,
        {
          principalId: reader,
          roleId: createdRole.role.roleId,
          collectionId: createdCollection.collection.collectionId,
        },
        correlation(),
      );
      assignments.push(createdAssignment.assignment.assignmentId);
      const refused = await expectHttp(
        service.deleteRole(
          session,
          createdRole.role.roleId,
          { expectedRevision: 2 },
          correlation(),
        ),
        409,
      );
      assert.deepEqual(refused.body, { reason: 'in-use', assignmentCount: 1 });
      // Delete the assignment, then the role and the collection.
      const deletedAssignment = await service.deleteAssignment(
        session,
        createdAssignment.assignment.assignmentId,
        correlation(),
      );
      assert.ok(deletedAssignment.receiptId);
      const deletedRole = await service.deleteRole(
        session,
        createdRole.role.roleId,
        { expectedRevision: 2 },
        correlation(),
      );
      assert.ok(deletedRole.receiptId);
      const remainingRoles = await service.roles();
      assert.equal(
        remainingRoles.items.some(
          (item) => item.roleId === createdRole.role.roleId,
        ),
        false,
      );
      const deletedCollection = await service.deleteCollection(
        session,
        createdCollection.collection.collectionId,
        { expectedRevision: 2 },
        correlation(),
      );
      assert.ok(deletedCollection.receiptId);
    });

    await check('D9 phase 2 refuses before a statement', async () => {
      const phaseTwo = new AccessService(
        { deployment: { phase: 2 } },
        {
          connection: {
            query: () => {
              throw new Error('The phase 2 service ran a statement.');
            },
          },
        },
      );
      const session = await sessionOf(admin);
      await expectHttp(phaseTwo.me(session), 404);
      await expectHttp(phaseTwo.roles(), 404);
      await expectHttp(
        phaseTwo.createRole(
          session,
          { name: 'S1B5 Phase Two', permissions: [] },
          randomUUID(),
        ),
        404,
      );
    });

    // ---- C1 to C9 and P1 to P4: the paths and the device count of the list read (S1-B5a) ----
    // The suite publishes its own small tree for these checks, through cc.publish_org_units as
    // D5 does. Publishing replaces the D tree; the cleanup restores the saved units and paths.
    const CROOT = unit('03s1b5ax0', 'S1B5a Root', '/', null);
    const CS = unit('03s1b5ax1', 'S1B5a School', '/S1B5a', CROOT.orgUnitId);
    const CG = unit('03s1b5ax2', 'S1B5a Group', '/S1B5a/Group', CS.orgUnitId);
    const CL = unit(
      '03s1b5ax3',
      'S1B5a Leaf',
      '/S1B5a/Group/Leaf',
      CG.orgUnitId,
    );
    const CG2 = unit(
      '03s1b5ax4',
      'S1B5a Group Two',
      '/S1B5a/Group Two',
      CS.orgUnitId,
    );
    const CL2 = unit(
      '03s1b5ax5',
      'S1B5a Leaf Two',
      '/S1B5a/Group Two/Leaf',
      CG2.orgUnitId,
    );
    const CD = unit(
      '03s1b5ax6',
      'S1B5a Deleted',
      '/S1B5a/Deleted',
      CS.orgUnitId,
    );
    const CJ = unit('03s1b5ax7', 'S1B5a Jones', '/S1B5a/Jones', CS.orgUnitId);
    const CJA = unit(
      '03s1b5ax8',
      'S1B5a Jones Annex',
      '/S1B5a/Jones Annex',
      CS.orgUnitId,
    );
    const CB = unit('03s1b5ax9', 'S1B5a b', '/S1B5a/b', CS.orgUnitId);
    const CC = unit('03s1b5axa', 'S1B5a C', '/S1B5a/C', CS.orgUnitId);
    const CA = unit('03s1b5axb', 'S1B5a a', '/S1B5a/a', CS.orgUnitId);
    const CTREE = [CROOT, CS, CG, CL, CG2, CL2, CD, CJ, CJA, CB, CC, CA];
    await publish(CTREE, admin);

    // One path per fixture device: a unit path of CTREE, or a path that no unit holds.
    const CDEVICES = [
      { deviceId: 's1b5a-school', path: CS.orgUnitPath },
      { deviceId: 's1b5a-group', path: CG.orgUnitPath },
      { deviceId: 's1b5a-leaf-1', path: CL.orgUnitPath },
      { deviceId: 's1b5a-leaf-2', path: CL.orgUnitPath },
      { deviceId: 's1b5a-group-two', path: CG2.orgUnitPath },
      { deviceId: 's1b5a-deleted-1', path: CD.orgUnitPath },
      { deviceId: 's1b5a-deleted-2', path: CD.orgUnitPath },
      { deviceId: 's1b5a-jones', path: CJ.orgUnitPath },
      { deviceId: 's1b5a-jones-lower', path: '/S1B5a/jones' },
      { deviceId: 's1b5a-jones-lower-2', path: '/S1B5a/jones' },
      { deviceId: 's1b5a-jones-annex', path: CJA.orgUnitPath },
      { deviceId: 's1b5a-jones-new', path: '/S1B5a/Jones/New' },
      { deviceId: 's1b5a-removed', path: CS.orgUnitPath, removed: true },
    ];
    for (const item of CDEVICES) {
      await sql(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,
          last_entity_sync,removed_at)
          VALUES($1,$2,$3,$4,clock_timestamp(),CASE WHEN $5 THEN clock_timestamp() END)`,
        [
          customer,
          item.deviceId,
          `S1B5a ${item.deviceId}`,
          item.path,
          item.removed === true,
        ],
      );
      devices.push(item.deviceId);
    }

    // The fixture collections, through the real save functions as the other checks do.
    const ownCollection = await collectionOf('S1B5a Own', [
      entry(CS.orgUnitId),
    ]);
    const subtreeCollection = await collectionOf('S1B5a Subtree', [
      entry(CS.orgUnitId, true),
    ]);
    const overlapCollection = await collectionOf('S1B5a Overlap', [
      entry(CS.orgUnitId, true),
      entry(CG.orgUnitId, true),
      entry(CL.orgUnitId),
    ]);
    const jonesCollection = await collectionOf('S1B5a Jones', [
      entry(CJ.orgUnitId),
    ]);
    const jonesTwinCollection = await collectionOf('S1B5a Jones Twin', [
      entry(CJ.orgUnitId),
    ]);
    const emptyCollection = await collectionOf('S1B5a Empty', [
      entry(CL2.orgUnitId),
    ]);
    const deletedCollection = await collectionOf('S1B5a Deleted', [
      entry(CD.orgUnitId),
    ]);
    const staleCollection = await collectionOf('S1B5a Stale', [
      entry(CS.orgUnitId),
    ]);
    const orderCollection = await collectionOf('S1B5a Order', [
      entry(CB.orgUnitId),
      entry(CC.orgUnitId),
      entry(CA.orgUnitId),
    ]);
    const nullCollection = await collectionOf('S1B5a Null', [
      entry(CJ.orgUnitId),
    ]);

    const listItemOf = async (collectionId) =>
      (await service.collections()).items.find(
        (item) => item.collectionId === collectionId,
      );
    const liveDevicesIn = (paths) =>
      CDEVICES.filter(
        (item) => item.removed !== true && paths.includes(item.path),
      ).length;
    const schoolSubtree = [
      CS.orgUnitPath,
      CG.orgUnitPath,
      CL.orgUnitPath,
      CG2.orgUnitPath,
      CL2.orgUnitPath,
      CD.orgUnitPath,
      CJ.orgUnitPath,
      CJA.orgUnitPath,
      CB.orgUnitPath,
      CC.orgUnitPath,
      CA.orgUnitPath,
    ];

    await check('C2 include descendants off', async () => {
      // Precondition: CS holds one live device, and its children hold more.
      assert.equal(liveDevicesIn([CS.orgUnitPath]), 1);
      assert.ok(
        liveDevicesIn([CG.orgUnitPath]) > 0,
        'the group holds a device',
      );
      const item = await listItemOf(ownCollection);
      assert.deepEqual(item.paths, [CS.orgUnitPath]);
      assert.equal(item.deviceCount, 1);
      assert.ok(
        item.deviceCount < liveDevicesIn(schoolSubtree),
        'the child devices are not counted',
      );
    });

    await check('C3 include descendants on', async () => {
      const item = await listItemOf(subtreeCollection);
      assert.deepEqual(item.paths, [CS.orgUnitPath]);
      assert.equal(item.deviceCount, liveDevicesIn(schoolSubtree));
      assert.ok(item.deviceCount > liveDevicesIn([CS.orgUnitPath]));
    });

    await check('C4 overlap counted once', async () => {
      const item = await listItemOf(overlapCollection);
      assert.deepEqual(item.paths, [
        CS.orgUnitPath,
        CG.orgUnitPath,
        CL.orgUnitPath,
      ]);
      assert.equal(item.deviceCount, liveDevicesIn(schoolSubtree));
      // The answer is the distinct count of the school subtree, not the sum over the entries:
      // the group and the leaf sit inside the school entry.
      assert.equal(
        item.deviceCount,
        new Set(
          CDEVICES.filter(
            (device) =>
              device.removed !== true && schoolSubtree.includes(device.path),
          ).map((device) => device.deviceId),
        ).size,
      );
    });

    await check('C5 exact path', async () => {
      // Precondition: CJ holds one live device. A device sits at the lower-case path, at the
      // sibling unit CJA, and at a path under CJ that no unit holds.
      const item = await listItemOf(jonesCollection);
      assert.deepEqual(item.paths, [CJ.orgUnitPath]);
      assert.equal(item.deviceCount, 1);
      for (const deviceId of [
        's1b5a-jones-lower',
        's1b5a-jones-annex',
        's1b5a-jones-new',
      ])
        assert.ok(
          CDEVICES.some((device) => device.deviceId === deviceId),
          `${deviceId} is a fixture`,
        );
    });

    await check('C6 live devices only', async () => {
      // Precondition: one live device and one removed device sit at the path of CS.
      assert.equal(
        CDEVICES.filter(
          (item) => item.path === CS.orgUnitPath && item.removed === true,
        ).length,
        1,
      );
      const item = await listItemOf(ownCollection);
      assert.equal(item.deviceCount, 1);
    });

    await check('C7 per collection', async () => {
      const first = await listItemOf(jonesCollection);
      const second = await listItemOf(jonesTwinCollection);
      assert.equal(first.deviceCount, 1);
      assert.equal(second.deviceCount, 1);
      assert.deepEqual(first.paths, second.paths);
    });

    await check('C1 present units only', async () => {
      // Precondition: CD holds two live devices, and the collection names CD.
      const before = await listItemOf(deletedCollection);
      assert.equal(before.deviceCount, 2);
      assert.equal(before.missingCount, 0);
      // cc.publish_org_units removes CD. Its two devices stay at the old path, and the missing
      // entry covers nothing.
      await publish(
        CTREE.filter((item) => item.orgUnitId !== CD.orgUnitId),
        admin,
      );
      const after = await listItemOf(deletedCollection);
      assert.equal(after.deviceCount, 0);
      assert.equal(after.missingCount, 1);
      assert.equal(after.entryCount, 1);
    });

    await check('C9 empty domain', async () => {
      const emptyItem = await listItemOf(emptyCollection);
      assert.deepEqual(emptyItem.paths, [CL2.orgUnitPath]);
      assert.equal(emptyItem.deviceCount, 0);
      // The collection of C1 is all missing: no count, and its last known path stays.
      const missingItem = await listItemOf(deletedCollection);
      assert.equal(missingItem.deviceCount, 0);
      assert.deepEqual(missingItem.paths, [CD.orgUnitPath]);
    });

    await check('P1 current path first', async () => {
      // The migrator writes a stale last known path on a present entry.
      await sql(
        `UPDATE cc.org_unit_collection_entries SET last_known_path=$2
          WHERE collection_id=$1 AND org_unit_id=$3`,
        [staleCollection, '/S1B5a/Stale', CS.orgUnitId],
      );
      const item = await listItemOf(staleCollection);
      assert.deepEqual(item.paths, [CS.orgUnitPath]);
    });

    await check('P2 missing entry path', async () => {
      // The entry of CD, deleted by C1, shows its last known path and no mark.
      const item = await listItemOf(deletedCollection);
      assert.deepEqual(item.paths, [CD.orgUnitPath]);
      assert.equal(item.missingCount, 1);
      assert.equal(item.deviceCount, 0);
    });

    await check('P3 stable order', async () => {
      // The entries were created as /S1B5a/b, /S1B5a/C, and /S1B5a/a.
      const item = await listItemOf(orderCollection);
      assert.deepEqual(item.paths, ['/S1B5a/C', '/S1B5a/a', '/S1B5a/b']);
    });

    await check('P4 no null element', async () => {
      // A migrator INSERT of a missing entry with a null last known path adds no element. The
      // list parse of the service proves the answer still matches the contract.
      await sql(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,
          include_descendants,last_known_path)
          VALUES($1,'03s1b5axmissing',false,NULL)`,
        [nullCollection],
      );
      const item = await listItemOf(nullCollection);
      assert.deepEqual(item.paths, [CJ.orgUnitPath]);
      assert.equal(item.entryCount, 2);
      assert.equal(item.missingCount, 1);
    });

    await check('C8 same units as the recompute', async () => {
      // A role with devices:read and an assignment for each fixture collection writes the scope
      // paths of the same unit rule. The live devices at those paths equal the deviceCount.
      // This check runs after C1 and P4 so that it covers all ten collections in their final
      // states: the Deleted collection after the publication removes its unit, and the Null
      // collection after the missing entry with a null last known path exists.
      const roleId = await roleOf('S1B5a Scope Reader', ['devices:read']);
      const scopeReader = await principal('scope-reader');
      const scopedDevices = async (assignmentId) =>
        (
          await sql(
            `SELECT count(DISTINCT d.device_id)::int AS count
              FROM cc.access_scope_paths s
              JOIN cc.devices d ON d.customer_id=$1 AND d.org_unit_path=s.org_unit_path
              WHERE s.assignment_id=$2 AND s.action='devices:read' AND d.removed_at IS NULL`,
            [customer, assignmentId],
          )
        ).rows[0].count;
      const collectionsUnderTest = [
        ownCollection,
        subtreeCollection,
        overlapCollection,
        jonesCollection,
        jonesTwinCollection,
        emptyCollection,
        deletedCollection,
        staleCollection,
        orderCollection,
        nullCollection,
      ];
      const assignmentsOf = new Map();
      for (const collectionId of collectionsUnderTest)
        assignmentsOf.set(
          collectionId,
          await assignmentOf(scopeReader, roleId, collectionId),
        );
      await recompute([scopeReader]);
      const comparedNames = [];
      for (const collectionId of collectionsUnderTest) {
        const item = await listItemOf(collectionId);
        assert.ok(item, `the list holds collection ${collectionId}`);
        assert.equal(
          await scopedDevices(assignmentsOf.get(collectionId)),
          item.deviceCount,
          `collection ${item.name}`,
        );
        comparedNames.push(item.name);
      }
      // The assignment comparison covers every fixture collection, including the all-missing
      // Deleted collection and the no-device Empty and Order collections.
      assert.deepEqual(comparedNames.sort(), [
        'S1B5a Deleted',
        'S1B5a Empty',
        'S1B5a Jones',
        'S1B5a Jones Twin',
        'S1B5a Null',
        'S1B5a Order',
        'S1B5a Overlap',
        'S1B5a Own',
        'S1B5a Stale',
        'S1B5a Subtree',
      ]);
    });

    // C6: Audit card 6, the soft delete of access roles, collections, and assignments.
    await check(
      'C6 SDS1: role reads skip a removed role, a save, a second delete, or an assignment of it answers 404, and a new role with the same name saves',
      async () => {
        // Preconditions: administrator C6 SDS1 is a platform administrator; tree TREE is
        // published; role name C6 SDS1 Role is free.
        await publish(TREE, admin);
        const adminSession = await sessionOf(admin);
        const name = 'C6 SDS1 Role';
        const created = await service.createRole(
          adminSession,
          { name, permissions: ['devices:read'] },
          correlation(),
        );
        const roleId = created.role.roleId;
        roles.push(roleId);
        const deleted = await service.deleteRole(
          adminSession,
          roleId,
          { expectedRevision: 1 },
          correlation(),
        );
        assert.ok(deleted.receiptId);
        const stamp = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_roles WHERE role_id=$1',
            [roleId],
          )
        ).rows[0];
        assert.ok(
          stamp?.deleted_at,
          'the removed role row is kept and stamped',
        );
        assert.equal(stamp.deleted_by, admin);
        const listed = await service.roles();
        assert.equal(
          listed.items.some((item) => item.roleId === roleId),
          false,
        );
        await expectHttp(service.role(roleId), 404);
        await expectHttp(
          service.saveRole(
            adminSession,
            roleId,
            {
              expectedRevision: 1,
              name: 'C6 SDS1 Role Two',
              permissions: ['devices:read'],
            },
            correlation(),
          ),
          404,
        );
        await expectHttp(
          service.deleteRole(
            adminSession,
            roleId,
            { expectedRevision: 1 },
            correlation(),
          ),
          404,
        );
        const collectionId = await collectionOf('C6 SDS1 Collection', [
          entry(A.orgUnitId),
        ]);
        await expectHttp(
          service.createAssignment(
            adminSession,
            { principalId: reader, roleId, collectionId },
            correlation(),
          ),
          404,
        );
        const replacement = await service.createRole(
          adminSession,
          { name, permissions: ['devices:read'] },
          correlation(),
        );
        roles.push(replacement.role.roleId);
        assert.notEqual(replacement.role.roleId, roleId);
        assert.equal(replacement.role.revision, 1);
        const after = await service.roles();
        assert.equal(
          after.items.find((item) => item.roleId === replacement.role.roleId)
            .assignmentCount,
          0,
        );
      },
    );
    await check(
      'C6 SDS2: collection reads skip a removed collection, an assignment of it answers 404, and a new collection with the same name saves',
      async () => {
        // Preconditions: administrator C6 SDS2 is a platform administrator; tree TREE is
        // published; role C6 SDS2 and collection name C6 SDS2 Collection are free.
        await publish(TREE, admin);
        const adminSession = await sessionOf(admin);
        const roleId = await roleOf('C6 SDS2 Role', ['devices:read']);
        const name = 'C6 SDS2 Collection';
        const collectionId = await collectionOf(name, [
          entry(A.orgUnitId, true),
        ]);
        const assignmentId = await assignmentOf(reader, roleId, collectionId);
        const deletedAssignment = await service.deleteAssignment(
          adminSession,
          assignmentId,
          correlation(),
        );
        assert.ok(deletedAssignment.receiptId);
        const deleted = await service.deleteCollection(
          adminSession,
          collectionId,
          { expectedRevision: 1 },
          correlation(),
        );
        assert.ok(deleted.receiptId);
        const stamp = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.org_unit_collections WHERE collection_id=$1',
            [collectionId],
          )
        ).rows[0];
        assert.ok(
          stamp?.deleted_at,
          'the removed collection row is kept and stamped',
        );
        assert.equal(stamp.deleted_by, admin);
        const listed = await service.collections();
        assert.equal(
          listed.items.some((item) => item.collectionId === collectionId),
          false,
        );
        await expectHttp(service.collection(collectionId), 404);
        await expectHttp(
          service.createAssignment(
            adminSession,
            { principalId: reader, roleId, collectionId },
            correlation(),
          ),
          404,
        );
        const replacement = await service.createCollection(
          adminSession,
          { name, entries: [entry(A.orgUnitId, true)] },
          correlation(),
        );
        collections.push(replacement.collection.collectionId);
        assert.notEqual(replacement.collection.collectionId, collectionId);
        assert.equal(replacement.collection.revision, 1);
        const after = await service.collections();
        assert.equal(
          after.items.find(
            (item) => item.collectionId === replacement.collection.collectionId,
          ).assignmentCount,
          0,
        );
      },
    );
    await check(
      'C6 SDS3: assignment reads skip a removed assignment, the role and collection counts exclude it, and the removed row is kept',
      async () => {
        // Preconditions: administrator C6 SDS3 is a platform administrator; tree TREE is
        // published; role C6 SDS3 and collection C6 SDS3 exist; holder C6 SDS3 exists.
        await publish(TREE, admin);
        const adminSession = await sessionOf(admin);
        const roleId = await roleOf('C6 SDS3 Role', ['devices:read']);
        const collectionId = await collectionOf('C6 SDS3 Collection', [
          entry(A.orgUnitId, true),
        ]);
        const holder = await principal('c6-sds3-holder');
        const assignmentId = await assignmentOf(holder, roleId, collectionId);
        const beforePage = await service.assignments({
          principalId: holder,
          limit: 100,
          offset: 0,
        });
        assert.equal(
          beforePage.items.some((row) => row.assignmentId === assignmentId),
          true,
        );
        const holderBefore = await versionOf(holder);
        const beforeMe = await service.me(await sessionOf(holder));
        assert.deepEqual(beforeMe.assignments, [
          {
            roleName: 'C6 SDS3 Role',
            collectionName: 'C6 SDS3 Collection',
          },
        ]);
        assert.equal(
          (await service.roles()).items.find((item) => item.roleId === roleId)
            .assignmentCount,
          1,
        );
        assert.equal(
          (await service.collections()).items.find(
            (item) => item.collectionId === collectionId,
          ).assignmentCount,
          1,
        );
        const deleted = await service.deleteAssignment(
          adminSession,
          assignmentId,
          correlation(),
        );
        assert.ok(deleted.receiptId);
        const stamp = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_assignments WHERE assignment_id=$1',
            [assignmentId],
          )
        ).rows[0];
        assert.ok(
          stamp?.deleted_at,
          'the removed assignment row is kept and stamped',
        );
        assert.equal(stamp.deleted_by, admin);
        const holderAfter = await versionOf(holder);
        assert.equal(
          holderAfter.permission_version,
          holderBefore.permission_version + 1,
        );
        const afterPage = await service.assignments({
          principalId: holder,
          limit: 100,
          offset: 0,
        });
        assert.equal(
          afterPage.items.some((row) => row.assignmentId === assignmentId),
          false,
        );
        assert.equal(afterPage.total, 0);
        const afterMe = await service.me(await sessionOf(holder));
        assert.deepEqual(afterMe.assignments, []);
        assert.deepEqual(afterMe.assetCoverage, []);
        assert.equal(
          (await service.roles()).items.find((item) => item.roleId === roleId)
            .assignmentCount,
          0,
        );
        assert.equal(
          (await service.collections()).items.find(
            (item) => item.collectionId === collectionId,
          ).assignmentCount,
          0,
        );
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.access_scope_paths WHERE assignment_id=$1',
              [assignmentId],
            )
          ).rows[0].count,
          0,
        );
      },
    );

    artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-s2b8-'));
    await chmod(artifactDirectory, 0o700);
    const s2b8Store = await createJobFileStore({
      location: artifactDirectory,
    });
    const BASE_ACTIONS = [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'devices:deprovision',
      'devices:wipe',
      'devices:export',
      'users:read',
      'users:write',
      'users:bulk-actions',
    ];
    const JOB_KIND = {
      deviceUpdate: 'device-update',
      userAttributeUpdate: 'user-attribute-update',
      userSchemaChange: 'user-schema-change',
      userAccountAction: 'user-account-action',
      userExport: 'user-export',
    };
    const JOB_PREFIX = {
      deviceUpdate: 'UPD',
      userAttributeUpdate: 'UAT',
      userSchemaChange: 'CAT',
      userAccountAction: 'UAC',
      userExport: 'EXP',
    };
    const JOB_SEQUENCE = {
      deviceUpdate: 'cc.job_number_upd',
      userAttributeUpdate: 'cc.job_number_uat',
      userSchemaChange: 'cc.job_number_cat',
      userAccountAction: 'cc.job_number_uac',
      userExport: 'cc.job_number_exp',
    };
    const addJob = async (
      type,
      { status = 'running', deleted = false } = {},
    ) => {
      const jobId = randomUUID();
      const displayId = (
        await sql('SELECT cc.job_display_id($1,nextval($2)) AS id', [
          JOB_PREFIX[type],
          JOB_SEQUENCE[type],
        ])
      ).rows[0].id;
      await sql(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
          requested_by,generation,target_count,correlation_id,type,workflow,config_path,
          deleted_at,deleted_by)
        VALUES($1,$2,$3,$4,$13,$5,$6,$7,1,1,$8,$9,'job-execution',$10,
          CASE WHEN $11 THEN clock_timestamp() ELSE NULL END,
          CASE WHEN $11 THEN $12::uuid ELSE NULL END)`,
        [
          jobId,
          displayId,
          customer,
          JOB_KIND[type],
          type.startsWith('user') ? 'user' : 'device',
          status,
          admin,
          randomUUID(),
          type,
          `${jobId}/jobConfig.json`,
          deleted,
          admin,
          type === 'userExport' ? 'rows' : 'devices',
        ],
      );
      jobIds.push(jobId);
      return { jobId, displayId };
    };
    const addExecution = async (
      jobId,
      {
        number = 1,
        status = 'running',
        runSubject = null,
        failure = null,
        cancelRequested = false,
      } = {},
    ) => {
      const executionId = randomUUID();
      const terminal = [
        'completed',
        'completed-with-errors',
        'failed',
        'needs-review',
        'cancelled',
      ].includes(status);
      await sql(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,
          kestra_execution_id,folder_path,run_subject,status,started_at,finished_at,
          failure,cancel_requested_at,cancel_requested_by)
        VALUES($1,$2,$3,'start',$4,$5,$6,$7,
          CASE WHEN $8 THEN clock_timestamp() ELSE NULL END,
          CASE WHEN $9 THEN clock_timestamp() ELSE NULL END,
          $10,
          CASE WHEN $11 THEN clock_timestamp() ELSE NULL END,
          CASE WHEN $11 THEN $12::uuid ELSE NULL END)`,
        [
          executionId,
          jobId,
          number,
          `s2b8-${executionId}`,
          `${jobId}/${executionId}`,
          runSubject,
          status,
          status !== 'queued',
          terminal,
          failure,
          cancelRequested,
          admin,
        ],
      );
      return { executionId };
    };
    const writeJobConfig = async (
      jobId,
      type,
      items,
      {
        dataKey = 'devices',
        batchSize = 100,
        roundSize = 250,
        options = {},
      } = {},
    ) => {
      await s2b8Store.writeJson(
        jobConfigPath(jobId),
        {
          type,
          jobId,
          customerId: customer,
          batchSize,
          options: { roundSize, ...options },
          data: {
            [dataKey]: items.map(({ id, value = {} }) => ({ [id]: value })),
            recorded: Object.fromEntries(
              items.map(({ id, path }) => [id, { orgUnitPath: path }]),
            ),
          },
        },
        JOB_BATCH_INPUT_MAX_BYTES,
      );
    };

    const state10RoleId = await roleOf('S2B8 role', BASE_ACTIONS);
    const state10CollectionId = await collectionOf('S2B8 collection', [
      entry(A.orgUnitId, true),
    ]);
    const secondRoleId = await roleOf('S2B8 second role', BASE_ACTIONS);
    const tech = await principal('S2B8 tech');
    await grant(tech, 'platform-users:manage');
    await assignmentOf(tech, state10RoleId, state10CollectionId);
    const techSecondAssignment = await assignmentOf(
      tech,
      secondRoleId,
      state10CollectionId,
    );
    await recompute([tech]);

    const other = await principal('S2B8 other');
    await assignmentOf(other, secondRoleId, state10CollectionId);
    await recompute([other]);

    const staleTech = await principal('S2B8 stale tech');
    const staleAssignment = await assignmentOf(
      staleTech,
      state10RoleId,
      state10CollectionId,
    );
    await service.deleteAssignment(
      await sessionOf(admin),
      staleAssignment,
      correlation(),
    );
    await recompute([staleTech]);

    const userTech = await principal('S2B8 user tech');
    const userRoleId = await roleOf('S2B8 user role', BASE_ACTIONS);
    await assignmentOf(userTech, userRoleId, state10CollectionId);
    await recompute([userTech]);

    const mainDeviceIds = [];
    for (let index = 0; index < 120; index += 1) {
      const deviceId = `s2b8-dev-${String(index).padStart(3, '0')}-${randomUUID().slice(0, 8)}`;
      await sql(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,
          last_entity_sync,removed_at)
          VALUES($1,$2,$3,$4,clock_timestamp(),NULL)`,
        [customer, deviceId, `S2B8 ${deviceId}`, AB.orgUnitPath],
      );
      devices.push(deviceId);
      mainDeviceIds.push(deviceId);
    }
    const outsideDeviceId = `s2b8-out-${randomUUID().slice(0, 8)}`;
    await sql(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,
        last_entity_sync,removed_at)
        VALUES($1,$2,$3,$4,clock_timestamp(),NULL)`,
      [customer, outsideDeviceId, `S2B8 ${outsideDeviceId}`, C.orgUnitPath],
    );
    devices.push(outsideDeviceId);
    const s2b8User = `s2b8-user-${randomUUID().slice(0, 8)}`;
    await sql(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,
        archived,two_step_enrolled,last_entity_sync)
        VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
      [customer, s2b8User, `${s2b8User}@example.org`, AB.orgUnitPath],
    );
    users.push(s2b8User);

    const mainJob = await addJob('deviceUpdate');
    const mainExecution = await addExecution(mainJob.jobId, {
      runSubject: tech,
      status: 'running',
    });
    const mainItems = mainDeviceIds.map((id) => ({
      id,
      path: AB.orgUnitPath,
    }));
    await writeJobConfig(mainJob.jobId, 'deviceUpdate', mainItems, {
      batchSize: 100,
      roundSize: 8,
    });
    for (let round = 1; round <= 9; round += 1) {
      const ids = mainDeviceIds.slice((round - 1) * 8, round * 8);
      await s2b8Store.writeJson(
        batchResultsRoundPath(
          mainJob.jobId,
          mainExecution.executionId,
          'updateApiData',
          0,
          round,
        ),
        { success: ids.map((id) => ({ [id]: {} })), failure: [] },
        JOB_RESULTS_MAX_BYTES,
      );
    }
    // Batch 0 holds ceil(100/8)=13 rounds. Slot 14 is a journal record, not a result.
    await s2b8Store.writeJson(
      batchResultsRoundPath(
        mainJob.jobId,
        mainExecution.executionId,
        'updateApiData',
        0,
        14,
      ),
      { round: 13, attempt: 1, sent: [mainDeviceIds[72]] },
      JOB_RESULTS_MAX_BYTES,
    );

    const oneItem = [{ id: mainDeviceIds[0], path: AB.orgUnitPath }];
    const finishedJob = await addJob('deviceUpdate');
    await addExecution(finishedJob.jobId, {
      runSubject: tech,
      status: 'completed',
    });
    await writeJobConfig(finishedJob.jobId, 'deviceUpdate', oneItem);

    const failedJob = await addJob('deviceUpdate');
    await addExecution(failedJob.jobId, {
      runSubject: tech,
      status: 'failed',
      failure: 'permission-denied',
    });
    await writeJobConfig(failedJob.jobId, 'deviceUpdate', oneItem);

    const refusedJob = await addJob('deviceUpdate');
    await addExecution(refusedJob.jobId, {
      runSubject: tech,
      status: 'running',
      failure: 'permission-denied',
    });
    await writeJobConfig(refusedJob.jobId, 'deviceUpdate', oneItem);

    const cancelJob = await addJob('deviceUpdate');
    await addExecution(cancelJob.jobId, {
      runSubject: tech,
      status: 'running',
      cancelRequested: true,
    });
    await writeJobConfig(cancelJob.jobId, 'deviceUpdate', oneItem);

    const deletedJob = await addJob('deviceUpdate', { deleted: true });
    await addExecution(deletedJob.jobId, {
      runSubject: tech,
      status: 'running',
    });
    await writeJobConfig(deletedJob.jobId, 'deviceUpdate', oneItem);

    const endedJob = await addJob('deviceUpdate');
    const endedExecution = await addExecution(endedJob.jobId, {
      runSubject: tech,
      status: 'running',
    });
    await writeJobConfig(endedJob.jobId, 'deviceUpdate', oneItem);
    await sql(
      'INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status) VALUES($1,$2,0,$3)',
      [endedExecution.executionId, 'updateApiData', 'succeeded'],
    );
    await sql(
      `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,
        attempt,item_count,success_count,failure_count,finished_at)
        VALUES($1,$2,0,$3,1,1,1,0,clock_timestamp())`,
      [endedExecution.executionId, 'updateApiData', 'succeeded'],
    );

    const categoryJob = await addJob('userSchemaChange', { status: 'queued' });
    await addExecution(categoryJob.jobId, {
      runSubject: tech,
      status: 'running',
    });
    await writeJobConfig(
      categoryJob.jobId,
      'userSchemaChange',
      [{ id: s2b8User, path: AB.orgUnitPath }],
      { dataKey: 'users' },
    );

    const duplicateJob = await addJob('deviceUpdate');
    await addExecution(duplicateJob.jobId, {
      number: 1,
      runSubject: tech,
      status: 'running',
    });
    const newExecution = await addExecution(duplicateJob.jobId, {
      number: 2,
      runSubject: tech,
      status: 'queued',
    });
    await writeJobConfig(duplicateJob.jobId, 'deviceUpdate', oneItem);
    await s2b8Store.writeJson(
      batchResultsPath(
        duplicateJob.jobId,
        newExecution.executionId,
        'updateApiData',
        0,
      ),
      { success: [{ [mainDeviceIds[0]]: {} }], failure: [] },
      JOB_RESULTS_MAX_BYTES,
    );

    const otherJob = await addJob('deviceUpdate');
    await addExecution(otherJob.jobId, {
      runSubject: other,
      status: 'running',
    });
    await writeJobConfig(otherJob.jobId, 'deviceUpdate', [
      { id: outsideDeviceId, path: C.orgUnitPath },
    ]);

    const unassigned = await principal('S2B8 unassigned');
    const unassignedJob = await addJob('deviceUpdate');
    await addExecution(unassignedJob.jobId, {
      runSubject: unassigned,
      status: 'running',
    });
    await writeJobConfig(unassignedJob.jobId, 'deviceUpdate', oneItem);

    const staleJob = await addJob('deviceUpdate');
    await addExecution(staleJob.jobId, {
      runSubject: staleTech,
      status: 'running',
    });
    await writeJobConfig(staleJob.jobId, 'deviceUpdate', oneItem);

    const userJob = await addJob('userAttributeUpdate', { status: 'queued' });
    await addExecution(userJob.jobId, {
      runSubject: userTech,
      status: 'running',
    });
    await writeJobConfig(
      userJob.jobId,
      'userAttributeUpdate',
      [{ id: s2b8User, path: AB.orgUnitPath }],
      { dataKey: 'users', options: { source: 'edit-list' } },
    );

    await check(
      'S2-B8 state 10: a kept role and a second role keep the job out of the list',
      async () => {
        assert.deepEqual(
          [...(await service.role(secondRoleId)).permissions].sort(),
          [...BASE_ACTIONS].sort(),
        );
        const before = await service.role(state10RoleId);
        const kept = await service.saveRole(
          await sessionOf(admin),
          state10RoleId,
          {
            expectedRevision: before.revision,
            name: 'S2B8 role',
            permissions: BASE_ACTIONS,
          },
          correlation(),
        );
        assert.deepEqual(kept.runningJobs, []);

        // The same person holds the second role with the same actions on the same collection.
        const compensated = await service.saveRole(
          await sessionOf(tech),
          state10RoleId,
          {
            expectedRevision: kept.role.revision,
            name: 'S2B8 role',
            permissions: BASE_ACTIONS.filter(
              (action) => action !== 'devices:write',
            ),
          },
          correlation(),
        );
        assert.deepEqual(compensated.runningJobs, []);
        assert.equal(compensated.role.revision, kept.role.revision + 1);
      },
    );

    await check(
      'S2-B8 state 10: removing the compensating assignment answers 48',
      async () => {
        const compensated = await service.role(state10RoleId);
        await service.deleteAssignment(
          await sessionOf(admin),
          techSecondAssignment,
          correlation(),
        );
        await recompute([tech]);
        const me = await service.me(await sessionOf(tech));
        assert.equal(
          me.assetCoverage.some((entry) => entry.action === 'devices:write'),
          false,
        );

        const restored = await service.saveRole(
          await sessionOf(admin),
          state10RoleId,
          {
            expectedRevision: compensated.revision,
            name: 'S2B8 role',
            permissions: BASE_ACTIONS,
          },
          correlation(),
        );
        assert.deepEqual(restored.runningJobs, []);

        const removed = await service.saveRole(
          await sessionOf(tech),
          state10RoleId,
          {
            expectedRevision: restored.role.revision,
            name: 'S2B8 role',
            permissions: BASE_ACTIONS.filter(
              (action) => action !== 'devices:write',
            ),
          },
          correlation(),
        );
        assert.deepEqual(removed.runningJobs, [
          {
            displayId: mainJob.displayId,
            entity: 'device',
            skippedCount: 48,
          },
        ]);
      },
    );

    await check(
      'S2-B8: queued, running, and awaiting-devices executions each give a line',
      async () => {
        const statusRoleId = await roleOf('S2B8 status role', BASE_ACTIONS);
        const statusTech = await principal('S2B8 status tech');
        await assignmentOf(statusTech, statusRoleId, state10CollectionId);
        await recompute([statusTech]);
        const statusJobs = [];
        for (const status of ['queued', 'running', 'awaiting-devices']) {
          const job = await addJob('deviceUpdate');
          await addExecution(job.jobId, {
            runSubject: statusTech,
            status,
          });
          await writeJobConfig(job.jobId, 'deviceUpdate', oneItem);
          statusJobs.push(job);
        }
        const before = await service.role(statusRoleId);
        const saved = await service.saveRole(
          await sessionOf(admin),
          statusRoleId,
          {
            expectedRevision: before.revision,
            name: 'S2B8 status role',
            permissions: BASE_ACTIONS.filter(
              (action) => action !== 'devices:write',
            ),
          },
          correlation(),
        );
        assert.equal(saved.runningJobs.length, 3);
        const byId = new Map(
          saved.runningJobs.map((entry) => [entry.displayId, entry]),
        );
        for (const job of statusJobs)
          assert.deepEqual(byId.get(job.displayId), {
            displayId: job.displayId,
            entity: 'device',
            skippedCount: 1,
          });
      },
    );

    await check('S2-B8: a user value job answers the entity user', async () => {
      const before = await service.role(userRoleId);
      const saved = await service.saveRole(
        await sessionOf(admin),
        userRoleId,
        {
          expectedRevision: before.revision,
          name: 'S2B8 user role',
          permissions: BASE_ACTIONS.filter(
            (action) => action !== 'users:write',
          ),
        },
        correlation(),
      );
      assert.deepEqual(saved.runningJobs, [
        {
          displayId: userJob.displayId,
          entity: 'user',
          skippedCount: 1,
        },
      ]);
    });

    await check(
      'S4-B3: a role save counts each user of a running move whose present OU or destination left the scope',
      async () => {
        // The second role keeps User Write over A and B. The saved role alone gives C and the root.
        const moveTech = await principal('S4B3 move tech');
        const savedRoleId = await roleOf('S4B3 saved role', BASE_ACTIONS);
        const keptRoleId = await roleOf('S4B3 kept role', BASE_ACTIONS);
        await assignmentOf(
          moveTech,
          savedRoleId,
          await collectionOf('S4B3 saved collection', [
            entry(ROOT.orgUnitId),
            entry(C.orgUnitId),
          ]),
        );
        await assignmentOf(moveTech, keptRoleId, state10CollectionId);
        await recompute([moveTech]);
        const rootUser = `s4b3-user-${randomUUID().slice(0, 8)}`;
        await sql(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,
            archived,two_step_enrolled,last_entity_sync)
            VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
          [customer, rootUser, `${rootUser}@example.org`, ROOT.orgUnitPath],
        );
        users.push(rootUser);
        const doneUser = `s4b3-done-${randomUUID().slice(0, 8)}`;
        const moveTo = async (destination) => {
          const job = await addJob('userAccountAction');
          const { executionId } = await addExecution(job.jobId, {
            runSubject: moveTech,
          });
          await writeJobConfig(
            job.jobId,
            'userAccountAction',
            [
              [s2b8User, AB.orgUnitPath],
              [rootUser, ROOT.orgUnitPath],
              [doneUser, ROOT.orgUnitPath],
            ].map(([id, path]) => ({
              id,
              path,
              value: {
                primaryEmail: `${id}@example.org`,
                action: 'move-org-unit',
                before: path,
                after: destination,
              },
            })),
            {
              dataKey: 'users',
              options: { source: 'selection', action: 'move-org-unit' },
            },
          );
          // The write step already answered this user, so no next round skips it.
          await s2b8Store.writeJson(
            batchResultsPath(job.jobId, executionId, 'updateApiData', 0),
            { success: [{ [doneUser]: {} }], failure: [] },
            JOB_RESULTS_MAX_BYTES,
          );
          return job;
        };
        const keptMove = await moveTo(A.orgUnitPath);
        const lostMove = await moveTo(C.orgUnitPath);
        const before = await service.role(savedRoleId);
        const saved = await service.saveRole(
          await sessionOf(admin),
          savedRoleId,
          {
            expectedRevision: before.revision,
            name: 'S4B3 saved role',
            permissions: BASE_ACTIONS.filter(
              (action) => action !== 'users:write',
            ),
          },
          correlation(),
        );
        assert.deepEqual(
          Object.fromEntries(
            saved.runningJobs.map(({ displayId, ...line }) => [
              displayId,
              line,
            ]),
          ),
          {
            // The user of the root lost the present OU. The other user keeps both.
            [keptMove.displayId]: { entity: 'user', skippedCount: 1 },
            // The user of B keeps the present OU, and the destination alone left the scope.
            [lostMove.displayId]: { entity: 'user', skippedCount: 2 },
          },
        );
      },
    );

    await check(
      'S5-B3: a role save without User Export counts the open users of a running user export',
      async () => {
        const name = 'S5B3 export role';
        const roleId = await roleOf(name, [...BASE_ACTIONS, 'users:export']);
        const exportTech = await principal('S5B3 export tech');
        await assignmentOf(exportTech, roleId, state10CollectionId);
        await recompute([exportTech]);
        // Batch 0 ended, and no result file is there. Batch 1 holds one round of 251 users.
        const batchSize = 251;
        const ids = Array.from(
          { length: 2 * batchSize },
          (_, index) => `s5b3-user-${index}`,
        );
        await sql(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,
            archived,two_step_enrolled,last_entity_sync)
            SELECT $1,id,id||'@example.org',$2,false,false,false,clock_timestamp()
              FROM unnest($3::text[]) id`,
          [customer, AB.orgUnitPath, ids],
        );
        users.push(...ids);
        const job = await addJob('userExport');
        const { executionId } = await addExecution(job.jobId, {
          runSubject: exportTech,
        });
        await writeJobConfig(
          job.jobId,
          'userExport',
          ids.map((id) => ({ id, path: AB.orgUnitPath })),
          { dataKey: 'users', batchSize },
        );
        await sql(
          "INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status) VALUES($1,'buildExport',0,'running')",
          [executionId],
        );
        await sql(
          `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,
            attempt,item_count,success_count,failure_count,finished_at)
            VALUES($1,'buildExport',0,'succeeded',1,$2,$2,0,clock_timestamp())`,
          [executionId, batchSize],
        );
        const reads = [];
        const counts = new RunningJobCounts(
          (text, values = []) => runtime.query(text, values),
          async () => ({
            exists: (path) => {
              reads.push(path);
              return s2b8Store.exists(path);
            },
            readJson: (path, limit) => s2b8Store.readJson(path, limit),
          }),
        );
        assert.deepEqual(await counts.forRole(roleId, correlation()), []);
        // One batch holds one round, so the count looks for one round file.
        assert.deepEqual(reads, [
          jobConfigPath(job.jobId),
          batchResultsPath(job.jobId, executionId, 'buildExport', 1),
          batchResultsRoundPath(job.jobId, executionId, 'buildExport', 1, 1),
        ]);
        const saved = await service.saveRole(
          await sessionOf(admin),
          roleId,
          {
            expectedRevision: (await service.role(roleId)).revision,
            name,
            permissions: BASE_ACTIONS,
          },
          correlation(),
        );
        assert.deepEqual(saved.runningJobs, [
          { displayId: job.displayId, entity: 'user', skippedCount: batchSize },
        ]);
      },
    );

    await check(
      'S2-B8: the API item action map equals the worker itemActions',
      async () => {
        const [update, status, command] = deviceJobTypes({});
        const exportDefinition = exportJobTypes({}).find(
          (definition) => definition.type === 'deviceExport',
        );
        const importApplyDefinition = importApplyJobType({});
        const userDefinition = userAttributeJobTypes({}).find(
          (definition) => definition.type === 'userAttributeUpdate',
        );
        const accountDefinition = userAccountJobTypes({}).find(
          (definition) => definition.type === 'userAccountAction',
        );
        const userExportDefinition = userExportJobTypes({}).find(
          (definition) => definition.type === 'userExport',
        );
        const userImportApplyDefinition = userImportApplyJobTypes({}).find(
          (definition) => definition.type === 'userImportApply',
        );
        const worker = {
          deviceUpdate: update.itemActions,
          deviceStatus: status.itemActions,
          deviceCommand: command.itemActions,
          deviceExport: exportDefinition.itemActions,
          deviceImportApply: importApplyDefinition.itemActions,
          userAttributeUpdate: userDefinition.itemActions,
          userAccountAction: accountDefinition.itemActions,
          userExport: userExportDefinition.itemActions,
          userImportApply: userImportApplyDefinition.itemActions,
        };
        assert.deepEqual(
          Object.keys(RUNNING_JOB_ITEM_ACTIONS).sort(),
          Object.keys(worker).sort(),
        );
        const compare = (type, item, options = {}) =>
          assert.deepEqual(
            RUNNING_JOB_ITEM_ACTIONS[type](item, options),
            worker[type](item, options),
            `${type} ${JSON.stringify(item)} ${JSON.stringify(options)}`,
          );
        const deviceId = 's2b8-map-device';
        compare('deviceUpdate', {
          [deviceId]: { notes: { before: null, requested: 'x' } },
        });
        compare('deviceUpdate', {
          [deviceId]: {
            orgUnitPath: { before: '/S1B5/A', requested: '/S1B5/C' },
          },
        });
        const allActions = [
          'disable',
          'reenable',
          'deprovision',
          'reboot',
          'wipe-users',
          'powerwash',
        ];
        for (const action of allActions) {
          compare('deviceStatus', { [deviceId]: {} }, { action });
          compare('deviceCommand', { [deviceId]: {} }, { action });
        }
        compare('deviceExport', { [deviceId]: {} });
        compare('userExport', { 's2b8-map-user': {} });
        for (const source of ['selection', 'edit-list'])
          compare('userAttributeUpdate', { 's2b8-map-user': {} }, { source });
        const accountItem = (action, before, after) => ({
          's2b8-map-user': {
            primaryEmail: 's2b8-map-user@example.org',
            action,
            before,
            after,
          },
        });
        for (const source of ['selection', 'one-user']) {
          for (const [action, before, after] of [
            ['suspend', false, true],
            ['reactivate', true, false],
            ['move-org-unit', '/S1B5/A', '/S1B5/C'],
            ['sign-out', null, null],
            ['require-password-change', null, null],
          ])
            compare('userAccountAction', accountItem(action, before, after), {
              source,
              action,
              roundSize: 250,
            });
          // Neither map guesses the destination of a move.
          for (const map of [RUNNING_JOB_ITEM_ACTIONS, worker])
            assert.throws(() =>
              map.userAccountAction(
                accountItem('move-org-unit', '/S1B5/A', null),
                { source, action: 'move-org-unit', roundSize: 250 },
              ),
            );
        }
        compare('deviceImportApply', {
          [deviceId]: { annotatedLocation: { before: null, requested: 'x' } },
        });
        for (const action of ['disable', 'reenable'])
          compare('deviceImportApply', {
            [deviceId]: { status: { action } },
          });
        compare('deviceImportApply', {
          [deviceId]: { status: { action: 'deprovision', reason: 'stolen' } },
        });
        compare('deviceImportApply', {
          [deviceId]: {
            orgUnitPath: { before: '/S1B5/A', requested: '/S1B5/C' },
          },
        });
        compare('deviceImportApply', {
          [deviceId]: {
            notes: { before: null, requested: 'x' },
            status: { action: 'disable' },
          },
        });
        const userImportOptions = { roundSize: 250, fields: [] };
        compare(
          'userImportApply',
          {
            's5b6-map-user': {
              row: 2,
              primaryEmail: 's5b6-map-user@example.org',
              changes: [
                {
                  type: 'status',
                  currentValue: 'active',
                  newValue: 'suspended',
                },
              ],
            },
          },
          userImportOptions,
        );
        compare(
          'userImportApply',
          {
            's5b6-map-user': {
              row: 2,
              primaryEmail: 's5b6-map-user@example.org',
              changes: [
                {
                  type: 'org-unit',
                  currentValue: '/S1B5/A',
                  newValue: '/S1B5/C',
                },
              ],
            },
          },
          userImportOptions,
        );
      },
    );
  } finally {
    if (artifactDirectory)
      await rm(artifactDirectory, { recursive: true, force: true });
    if (outsiderCreated) {
      const adminSession = await connect('postgres', 'cc-app');
      try {
        await adminSession.query(
          `REVOKE CONNECT ON DATABASE "cc-app" FROM "${outsiderName}"`,
        );
        await adminSession.query(
          `REVOKE USAGE ON SCHEMA cc FROM "${outsiderName}"`,
        );
        await adminSession.query(`DROP ROLE "${outsiderName}"`);
      } finally {
        await close(adminSession);
      }
    }
    await sql('DELETE FROM cc.devices WHERE device_id=ANY($1::text[])', [
      devices,
    ]);
    await sql('DELETE FROM cc.users WHERE user_id=ANY($1::text[])', [users]);
    if (jobIds.length)
      await clearJobs(sql, 'j.job_id=ANY($1::uuid[])', [jobIds]);
    await clearAccessRows(sql, { principals, roles, collections, assignments });
    await sql(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.access_definition_changes WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.application_access_changes WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    // Audit card 3: security events are append-only. The events stay, and so do the principals
    // the events name (eng-lead ruling P4).
    await sql(
      `DELETE FROM cc.application_principals p
        WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [principals],
    );
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    for (const item of saved.units)
      await sql(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
          VALUES($1,$2,$3,$4,$5,$6)`,
        [
          item.customer_id,
          item.org_unit_id,
          item.org_unit_path,
          item.parent_org_unit_id,
          item.name,
          item.observed_at,
        ],
      );
    await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    if (saved.hierarchy)
      await sql(
        `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,failure,failed_at)
          VALUES($1,$2,$3,$4,$5,$6)`,
        [
          saved.hierarchy.customer_id,
          saved.hierarchy.revision,
          saved.hierarchy.refreshed_at,
          saved.hierarchy.unit_count,
          saved.hierarchy.failure,
          saved.hierarchy.failed_at,
        ],
      );
    for (const item of saved.entries)
      await sql(
        'UPDATE cc.org_unit_collection_entries SET last_known_path=$3 WHERE collection_id=$1 AND org_unit_id=$2',
        [item.collection_id, item.org_unit_id, item.last_known_path],
      );
    await sql(`UPDATE cc.google_connection SET active=$1 WHERE singleton`, [
      saved.connection.active,
    ]);
    const remainingChanges = await count(
      'access_definition_changes',
      'WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    if (remainingChanges)
      failures.push(`cleanup: ${remainingChanges} access receipts remain`);
  }

  if (failures.length)
    throw new Error(`access routes: ${failures.join(' | ')}`);
  return results;
}
