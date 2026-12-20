import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  ACCESS_LIMITS,
  accessRejectionSchema,
} from '@campus/application-contracts';

/**
 * S1-B4: the access saves of OU design 7.5, their receipts, their events, and their refusals. Each
 * check states its preconditions first, and the suite restores every row it changes.
 */
export async function qualifyAccessSaves({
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
      // X2: every DETAIL that the suite asserts is a reason of accessRejectionSchema.
      if (expected.detail)
        accessRejectionSchema.parse({ reason: error.detail });
      if (expected.noDetail && error.detail !== undefined)
        throw new Error(`detail ${error.detail} instead of none`);
      if (expected.hint && error.hint !== expected.hint)
        throw new Error(`hint ${error.hint} instead of ${expected.hint}`);
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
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
      [id, issuer, `s1b4-${label}-${randomUUID()}`, `S1B4 ${label}`, enabled],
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
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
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
  const publish = async (units, requester) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      generation,
      JSON.stringify(units),
      requester,
    ]);
  const recompute = (ids) =>
    sql('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const scopePaths = async (principalId, action) =>
    (
      await sql(
        'SELECT org_unit_path,assignment_id FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2 ORDER BY org_unit_path',
        [principalId, action],
      )
    ).rows;
  const entry = (orgUnitId, includeDescendants = false) => ({
    orgUnitId,
    includeDescendants,
  });

  const saveCall = (name, values) =>
    answer(
      runtime,
      `SELECT cc.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
      values,
    );
  const createRole = (actor, name, permissions, correlation, version = 1) =>
    saveCall('create_access_role', [
      actor,
      version,
      name,
      permissions,
      correlation,
    ]);
  const saveRole = (
    actor,
    roleId,
    expected,
    name,
    permissions,
    correlation,
    version = 1,
  ) =>
    saveCall('save_access_role', [
      actor,
      version,
      roleId,
      expected,
      name,
      permissions,
      correlation,
    ]);
  const deleteRole = (actor, roleId, expected, correlation, version = 1) =>
    saveCall('delete_access_role', [
      actor,
      version,
      roleId,
      expected,
      correlation,
    ]);
  const createCollection = (actor, name, entries, correlation, version = 1) =>
    saveCall('create_org_unit_collection', [
      actor,
      version,
      name,
      JSON.stringify(entries),
      correlation,
    ]);
  const saveCollection = (
    actor,
    collectionId,
    expected,
    name,
    entries,
    correlation,
    version = 1,
  ) =>
    saveCall('save_org_unit_collection', [
      actor,
      version,
      collectionId,
      expected,
      name,
      JSON.stringify(entries),
      correlation,
    ]);
  const deleteCollection = (
    actor,
    collectionId,
    expected,
    correlation,
    version = 1,
  ) =>
    saveCall('delete_org_unit_collection', [
      actor,
      version,
      collectionId,
      expected,
      correlation,
    ]);
  const createAssignment = (
    actor,
    principalId,
    roleId,
    collectionId,
    correlation,
    version = 1,
  ) =>
    saveCall('create_access_assignment', [
      actor,
      version,
      principalId,
      roleId,
      collectionId,
      correlation,
    ]);
  const deleteAssignment = (actor, assignmentId, correlation, version = 1) =>
    saveCall('delete_access_assignment', [
      actor,
      version,
      assignmentId,
      correlation,
    ]);

  /** The eight saves in card order, for the authority and privilege checks. */
  const eightCalls = (who, roleId, collectionId, assignmentId, correlation) => [
    [
      'create_access_role',
      [who, 1, 'S1B4 Role', ['devices:read'], correlation],
    ],
    [
      'save_access_role',
      [who, 1, roleId, 1, 'S1B4 Role', ['devices:read'], correlation],
    ],
    ['delete_access_role', [who, 1, roleId, 1, correlation]],
    [
      'create_org_unit_collection',
      [who, 1, 'S1B4 Collection', JSON.stringify([entry(SMITH)]), correlation],
    ],
    [
      'save_org_unit_collection',
      [
        who,
        1,
        collectionId,
        1,
        'S1B4 Collection',
        JSON.stringify([entry(SMITH)]),
        correlation,
      ],
    ],
    ['delete_org_unit_collection', [who, 1, collectionId, 1, correlation]],
    [
      'create_access_assignment',
      [who, 1, who, roleId, collectionId, correlation],
    ],
    ['delete_access_assignment', [who, 1, assignmentId, correlation]],
  ];

  /** Every definition table, both counters, the receipt count, and the event count. */
  const snapshot = async () => ({
    roles: (
      await sql(
        'SELECT role_id,name,builtin,revision,changed_by,changed_at::text AS changed_at FROM cc.access_roles ORDER BY role_id',
      )
    ).rows,
    roleActions: (
      await sql(
        'SELECT role_id,action FROM cc.access_role_actions ORDER BY role_id,action',
      )
    ).rows,
    collections: (
      await sql(
        'SELECT collection_id,customer_id,name,revision,changed_by,changed_at::text AS changed_at FROM cc.org_unit_collections ORDER BY collection_id',
      )
    ).rows,
    entries: (
      await sql(
        'SELECT collection_id,org_unit_id,include_descendants,last_known_path FROM cc.org_unit_collection_entries ORDER BY collection_id,org_unit_id',
      )
    ).rows,
    assignments: (
      await sql(
        'SELECT assignment_id,principal_id,role_id,collection_id FROM cc.access_assignments ORDER BY assignment_id',
      )
    ).rows,
    scopePaths: (
      await sql(
        'SELECT principal_id,action,org_unit_path,assignment_id FROM cc.access_scope_paths ORDER BY principal_id,action,org_unit_path,assignment_id',
      )
    ).rows,
    changes: await count('access_definition_changes'),
    events: await count('security_events'),
    principals: (
      await sql(
        'SELECT id,permission_version,scope_revision,enabled FROM cc.application_principals ORDER BY id',
      )
    ).rows,
  });

  const successRun = async (actor, label) => {
    const correlation = () => {
      const id = randomUUID();
      correlations.push(id);
      return id;
    };
    const calls = [];
    const roleName = `${label} Role ${randomUUID().slice(0, 8)}`;
    const createdRole = await createRole(
      actor,
      roleName,
      ['devices:read'],
      correlation(),
    );
    roles.push(createdRole.role.roleId);
    calls.push(['role', 'create', createdRole, createdRole.role.roleId]);
    const collectionName = `${label} Collection ${randomUUID().slice(0, 8)}`;
    const createdCollection = await createCollection(
      actor,
      collectionName,
      [entry(SMITH)],
      correlation(),
    );
    collections.push(createdCollection.collection.collectionId);
    calls.push([
      'collection',
      'create',
      createdCollection,
      createdCollection.collection.collectionId,
    ]);
    const holder = await principal(`${label.toLowerCase()}-holder`);
    const createdAssignment = await createAssignment(
      actor,
      holder,
      createdRole.role.roleId,
      createdCollection.collection.collectionId,
      correlation(),
    );
    assignments.push(createdAssignment.assignment.assignmentId);
    calls.push([
      'assignment',
      'create',
      createdAssignment,
      createdAssignment.assignment.assignmentId,
    ]);
    const savedRole = await saveRole(
      actor,
      createdRole.role.roleId,
      1,
      `${roleName} Two`,
      ['devices:read', 'devices:write'],
      correlation(),
    );
    calls.push(['role', 'save', savedRole, createdRole.role.roleId]);
    const savedCollection = await saveCollection(
      actor,
      createdCollection.collection.collectionId,
      1,
      `${collectionName} Two`,
      [entry(SMITH, true)],
      correlation(),
    );
    calls.push([
      'collection',
      'save',
      savedCollection,
      createdCollection.collection.collectionId,
    ]);
    const deletedAssignment = await deleteAssignment(
      actor,
      createdAssignment.assignment.assignmentId,
      correlation(),
    );
    calls.push([
      'assignment',
      'delete',
      deletedAssignment,
      createdAssignment.assignment.assignmentId,
    ]);
    const deletedCollection = await deleteCollection(
      actor,
      createdCollection.collection.collectionId,
      2,
      correlation(),
    );
    calls.push([
      'collection',
      'delete',
      deletedCollection,
      createdCollection.collection.collectionId,
    ]);
    const deletedRole = await deleteRole(
      actor,
      createdRole.role.roleId,
      2,
      correlation(),
    );
    calls.push(['role', 'delete', deletedRole, createdRole.role.roleId]);
    return { calls, holder };
  };

  try {
    // The published tree of the suite (baseline section 8, plus 501 generated units for L1).
    const publisher = await principal('publisher');
    await publish(tree(), publisher);

    // A1: the authority refusal of each save (OU design :238).
    await check(
      'A1: each of the eight saves refuses a caller without current platform-users:manage and changes nothing',
      async () => {
        // Preconditions: actor A1 is a platform administrator; callers A1 read-only, disabled, and stale; role A1, collection A1, and assignment A1; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('a1-actor');
        const readOnly = await principal('a1-read-only');
        await grant(readOnly, 'platform-users:read');
        const disabled = await principal('a1-disabled', { enabled: false });
        await grant(disabled, 'platform-users:manage');
        const stale = await principal('a1-stale');
        await grant(stale, 'platform-users:manage');
        await sql(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [stale],
        );
        const targetRole = await roleOf('A1 Role', ['devices:read']);
        const targetCollection = await collectionOf('A1 Collection', [
          [SMITH, false],
        ]);
        const person = await principal('a1-person');
        const targetAssignment = await assignmentOf(
          person,
          targetRole,
          targetCollection,
        );
        const calls = (who) =>
          eightCalls(
            who,
            targetRole,
            targetCollection,
            targetAssignment,
            randomUUID(),
          );
        const before = await snapshot();
        for (const [label, who] of [
          ['read-only', readOnly],
          ['disabled', disabled],
          ['stale', stale],
        ])
          for (const [name, values] of calls(who))
            await rejects(saveCall(name, values), { code: '42501' }).catch(
              (error) => {
                throw new Error(`${label} ${name}: ${error.message}`);
              },
            );
        assert.deepEqual(await snapshot(), before);
        // The platform administrator performs one valid call, so the refusal is the actor rule and
        // not a broken fixture.
        const created = await createRole(
          actor,
          'A1 Control',
          ['devices:read'],
          randomUUID(),
        );
        roles.push(created.role.roleId);
        assert.equal(created.role.revision, 1);
      },
    );
    // A2: the authority check after the lock, in two sessions (eng-lead rule 5).
    await check(
      'A2: the role save and the assignment create wait on the global access lock, then refuse a revoked caller, and both controls succeed',
      async () => {
        // Preconditions: actor A2 is a platform administrator; callers A2 caller and A2 control
        // hold platform-users:manage; target A2 holds platform-users:read; role A2 and collection
        // A2 exist; an open cc.change_platform_access holds the global access lock.
        const actor = await platformAdmin('a2-actor');
        const caller = await principal('a2-caller');
        await grant(caller, 'platform-users:manage');
        const assignmentCaller = await principal('a2-assignment-caller');
        await grant(assignmentCaller, 'platform-users:manage');
        const control = await principal('a2-control');
        await grant(control, 'platform-users:manage');
        const target = await principal('a2-target');
        await grant(target, 'platform-users:read');
        const assignmentPrincipal = await principal('a2-assignment');
        const targetRole = await roleOf('A2 Role', ['devices:read']);
        const targetCollection = await collectionOf('A2 Collection', [
          [SMITH, false],
        ]);
        const holder = await connect('cc-migrator', 'cc-app');
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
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
        const change = (label, targetId, targetVersion, enabled = true) =>
          holder
            .query(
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
            )
            .catch((error) => {
              throw new Error(
                `${label}: ${error.detail ?? ''} ${error.message}`,
              );
            });
        // Each call starts only when the holder's transaction is open and the wait is measured.
        const call = (label, who, correlation) =>
          label === 'role save'
            ? runtime.query(
                'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6,$7) AS result',
                [
                  who,
                  1,
                  targetRole,
                  1,
                  'A2 Saved',
                  ['devices:read'],
                  correlation,
                ],
              )
            : runtime.query(
                'SELECT cc.create_access_assignment($1,$2,$3,$4,$5,$6) AS result',
                [
                  who,
                  1,
                  assignmentPrincipal,
                  targetRole,
                  targetCollection,
                  correlation,
                ],
              );
        const labels = ['role save', 'assignment create'];
        const callers = new Map([
          ['role save', caller],
          ['assignment create', assignmentCaller],
        ]);
        let pending = null;
        try {
          // The revocation of the caller holds the lock, and each call waits on the advisory lock,
          // then refuses.
          for (const label of labels) {
            const who = callers.get(label);
            const callerRow = await versionOf(who);
            await holder.query('BEGIN');
            await change(label, who, callerRow.permission_version);
            const callerPid = (
              await runtime.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            pending = call(label, who, randomUUID());
            pending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(callerPid),
              true,
              `${label} waits on the advisory lock`,
            );
            await holder.query('COMMIT');
            await rejects(pending, { code: '42501' });
            pending = null;
          }
          // The controls: the change names another principal, and both calls succeed.
          for (const [index, label] of labels.entries()) {
            const targetRow = await versionOf(target);
            await holder.query('BEGIN');
            await change(
              label,
              target,
              targetRow.permission_version,
              index === 0,
            );
            const controlPid = (
              await runtime.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            pending = call(label, control, randomUUID());
            pending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(controlPid),
              true,
              `${label} control waits on the advisory lock`,
            );
            await holder.query('COMMIT');
            const succeeded = (await pending).rows[0].result;
            if (label === 'role save') assert.equal(succeeded.role.revision, 2);
            else
              assert.equal(
                succeeded.assignment.principalId,
                assignmentPrincipal,
              );
            pending = null;
          }
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await holder.end().catch(() => undefined);
          correlations.push(
            ...(
              await sql(
                'SELECT correlation_id FROM cc.application_access_changes WHERE actor_id=$1',
                [actor],
              )
            ).rows.map((row) => row.correlation_id),
          );
        }
      },
    );
    // B20: the built-in roles stay fixed (Q8).
    await check(
      'B20: a save and a delete of each built-in role and an assignment of Platform Admin answer builtin-fixed, and nothing changes',
      async () => {
        // Preconditions: actor B20 is a platform administrator; person B20 and collection B20
        // exist; both built-in roles are at revision 1; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('b20-actor');
        const person = await principal('b20-person');
        const targetCollection = await collectionOf('B20 Collection', [
          [SMITH, false],
        ]);
        const platformRole = await builtinRole('platform-admin');
        const assetRole = await builtinRole('asset-super-admin');
        const before = await snapshot();
        for (const [label, roleId] of [
          ['platform-admin', platformRole],
          ['asset-super-admin', assetRole],
        ]) {
          const stored = (
            await sql(
              'SELECT revision,name FROM cc.access_roles WHERE role_id=$1',
              [roleId],
            )
          ).rows[0];
          await rejects(
            saveRole(
              actor,
              roleId,
              stored.revision,
              `${stored.name} Two`,
              ['devices:read'],
              randomUUID(),
            ),
            { code: 'P0001', detail: 'builtin-fixed' },
          );
          await rejects(
            deleteRole(actor, roleId, stored.revision, randomUUID()),
            {
              code: 'P0001',
              detail: 'builtin-fixed',
            },
          );
        }
        await rejects(
          createAssignment(
            actor,
            person,
            platformRole,
            targetCollection,
            randomUUID(),
          ),
          { code: 'P0001', detail: 'builtin-fixed' },
        );
        assert.deepEqual(await snapshot(), before);
      },
    );
    // V1: the stale revision of a save and a delete (E2).
    await check(
      'V1: the role and collection saves and deletes refuse the revision minus one and plus one and change nothing',
      async () => {
        // Preconditions: actor V1 is a platform administrator; one role and one collection per delta at revision 1; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('v1-actor');
        const cases = [];
        for (const delta of [-1, 1]) {
          const targetRole = await roleOf(`V1 Role ${delta}`, ['devices:read']);
          const targetCollection = await collectionOf(
            `V1 Collection ${delta}`,
            [[SMITH, false]],
          );
          cases.push([
            'save_access_role',
            [
              actor,
              1,
              targetRole,
              1 + delta,
              'V1 Saved',
              ['devices:read'],
              randomUUID(),
            ],
          ]);
          cases.push([
            'delete_access_role',
            [actor, 1, targetRole, 1 + delta, randomUUID()],
          ]);
          cases.push([
            'save_org_unit_collection',
            [
              actor,
              1,
              targetCollection,
              1 + delta,
              'V1 Saved Collection',
              JSON.stringify([entry(SMITH)]),
              randomUUID(),
            ],
          ]);
          cases.push([
            'delete_org_unit_collection',
            [actor, 1, targetCollection, 1 + delta, randomUUID()],
          ]);
        }
        const before = await snapshot();
        for (const [name, values] of cases)
          await rejects(saveCall(name, values), {
            code: 'P0001',
            detail: 'revision-changed',
          });
        assert.deepEqual(await snapshot(), before);
      },
    );
    // V2: the revision step of a create and a save.
    await check(
      'V2: a create answers revision 1, and each save adds one and sets changed_by to the actor',
      async () => {
        // Preconditions: actor V2 is a platform administrator; no role or collection yet; hierarchy revision 1, 512 units; the role names the two actions in reverse catalog order.
        const actor = await platformAdmin('v2-actor');
        const createdRole = await createRole(
          actor,
          'V2 Role',
          ['users:read', 'devices:read'],
          randomUUID(),
        );
        roles.push(createdRole.role.roleId);
        assert.equal(createdRole.role.revision, 1);
        assert.deepEqual(createdRole.role.permissions, [
          'devices:read',
          'users:read',
        ]);
        const createdCollection = await createCollection(
          actor,
          'V2 Collection',
          [entry(SMITH)],
          randomUUID(),
        );
        collections.push(createdCollection.collection.collectionId);
        assert.equal(createdCollection.collection.revision, 1);
        const savedRole = await saveRole(
          actor,
          createdRole.role.roleId,
          1,
          'V2 Role Two',
          ['devices:read'],
          randomUUID(),
        );
        assert.equal(savedRole.role.revision, 2);
        const savedCollection = await saveCollection(
          actor,
          createdCollection.collection.collectionId,
          1,
          'V2 Collection Two',
          [entry(JONES)],
          randomUUID(),
        );
        assert.equal(savedCollection.collection.revision, 2);
        const roleRow = (
          await sql('SELECT changed_by FROM cc.access_roles WHERE role_id=$1', [
            createdRole.role.roleId,
          ])
        ).rows[0];
        assert.equal(roleRow.changed_by, actor);
        const collectionRow = (
          await sql(
            'SELECT changed_by FROM cc.org_unit_collections WHERE collection_id=$1',
            [createdCollection.collection.collectionId],
          )
        ).rows[0];
        assert.equal(collectionRow.changed_by, actor);
      },
    );
    // N1: the case-insensitive name rule (default 11).
    await check(
      'N1: a name equal to another role or collection name without letter case answers name-taken, and a save that keeps its own name passes',
      async () => {
        // Preconditions: actor N1 is a platform administrator; roles N1 Alpha and N1 Beta; collections N1 Fixture and N1 Other; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('n1-actor');
        await rejects(
          createRole(actor, 'platform admin', ['devices:read'], randomUUID()),
          {
            code: 'P0001',
            detail: 'name-taken',
          },
        );
        const alpha = await roleOf('N1 Alpha', ['devices:read']);
        await roleOf('N1 Beta', ['devices:read']);
        await rejects(
          saveRole(actor, alpha, 1, 'n1 beta', ['devices:read'], randomUUID()),
          { code: 'P0001', detail: 'name-taken' },
        );
        const kept = await saveRole(
          actor,
          alpha,
          1,
          'N1 ALPHA',
          ['devices:read'],
          randomUUID(),
        );
        assert.equal(kept.role.name, 'N1 ALPHA');
        await collectionOf('N1 Fixture', [[SMITH, false]]);
        const other = await collectionOf('N1 Other', [[SMITH, false]]);
        await rejects(
          createCollection(actor, 'n1 fixture', [entry(SMITH)], randomUUID()),
          { code: 'P0001', detail: 'name-taken' },
        );
        await rejects(
          saveCollection(
            actor,
            other,
            1,
            'N1 FIXTURE',
            [entry(SMITH)],
            randomUUID(),
          ),
          { code: 'P0001', detail: 'name-taken' },
        );
      },
    );
    // N2: the name rules of each role and collection write.
    await check(
      'N2: an empty name, a blank name, Unicode white space, and 101 code points answer name-invalid on each role and collection write, and 100 surrogate-pair characters pass',
      async () => {
        // Preconditions: actor N2 is a platform administrator; role N2 Saved Role and collection N2 Saved Collection hold the initial names; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('n2-actor');
        const savedRole = await roleOf('N2 Saved Role', ['devices:read']);
        const savedCollection = await collectionOf('N2 Saved Collection', [
          [SMITH, false],
        ]);
        const before = await snapshot();
        const blanks = [
          '',
          '   ',
          '😀'.repeat(101),
          '\u00a0',
          '\u2007',
          '\u202f',
        ];
        const writes = {
          'role create': (name) =>
            createRole(actor, name, ['devices:read'], randomUUID()),
          'role save': (name) =>
            saveRole(actor, savedRole, 1, name, ['devices:read'], randomUUID()),
          'collection create': (name) =>
            createCollection(actor, name, [entry(SMITH)], randomUUID()),
          'collection save': (name) =>
            saveCollection(
              actor,
              savedCollection,
              1,
              name,
              [entry(SMITH)],
              randomUUID(),
            ),
        };
        for (const blank of blanks)
          for (const [label, write] of Object.entries(writes))
            await rejects(write(blank), {
              code: '22023',
              detail: 'name-invalid',
            }).catch((error) => {
              throw new Error(`${label}: ${error.message}`);
            });
        assert.deepEqual(await snapshot(), before);
        const hundred = await createRole(
          actor,
          '😀'.repeat(100),
          ['devices:read'],
          randomUUID(),
        );
        roles.push(hundred.role.roleId);
        assert.equal(hundred.role.name, '😀'.repeat(100));
      },
    );
    // P1: the permission list.
    await check(
      'P1: a null, empty, duplicate, non-asset, and unknown permission list answers permission-invalid',
      async () => {
        // Preconditions: actor P1 is a platform administrator; no role yet; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('p1-actor');
        const before = await snapshot();
        for (const permissions of [
          null,
          [],
          ['devices:read', 'devices:read'],
          ['platform-users:manage'],
          ['unknown:read'],
        ])
          await rejects(
            createRole(actor, 'P1 Role', permissions, randomUUID()),
            { code: '22023', detail: 'permission-invalid' },
          );
        assert.deepEqual(await snapshot(), before);
      },
    );
    // C1: the collection entries.
    await check(
      'C1: no entry, an absent unit, a malformed list, and a duplicate entry answer collection-empty, entry-unknown, and 22023',
      async () => {
        // Preconditions: actor C1 is a platform administrator; collection C1 Base holds Smith;
        // hierarchy revision 1, 512 units.
        const actor = await platformAdmin('c1-actor');
        await rejects(createCollection(actor, 'C1 Empty', [], randomUUID()), {
          code: '22023',
          detail: 'collection-empty',
        });
        await rejects(
          createCollection(
            actor,
            'C1 Absent',
            [entry('03savabsent')],
            randomUUID(),
          ),
          { code: '22023', detail: 'entry-unknown' },
        );
        const base = await collectionOf('C1 Base', [[SMITH, false]]);
        await rejects(
          saveCollection(
            actor,
            base,
            1,
            'C1 Base',
            [entry(SMITH), entry('03savabsent')],
            randomUUID(),
          ),
          { code: '22023', detail: 'entry-unknown' },
        );
        for (const [label, entries] of [
          ['C1 Bare', [{ orgUnitId: SMITH }]],
          ['C1 Extra', [{ ...entry(SMITH), other: true }]],
          ['C1 Twice', [entry(SMITH), entry(SMITH)]],
          ['C1 Text', 'not-an-array'],
        ])
          await rejects(createCollection(actor, label, entries, randomUUID()), {
            code: '22023',
            noDetail: true,
          });
      },
    );
    // C2: a missing entry stays (default 10).
    await check(
      'C2: a kept missing entry stays with its last known path, and a new entry takes the current path',
      async () => {
        // Preconditions: actor C2 is a platform administrator; collection C2 holds the Staff unit; the published tree drops that unit, and one Students entry stays current.
        const actor = await platformAdmin('c2-actor');
        const requester = await principal('c2-publisher');
        const targetCollection = await collectionOf('C2 Collection', [
          [SMITH_STAFF, false],
        ]);
        const withoutStaff = tree().filter(
          (unit) => unit.orgUnitId !== SMITH_STAFF,
        );
        await publish(withoutStaff, requester);
        const saved = await saveCollection(
          actor,
          targetCollection,
          1,
          'C2 Collection',
          [entry(SMITH_STAFF), entry(SMITH_STUDENTS, true)],
          randomUUID(),
        );
        assert.equal(saved.affectedPrincipals, 0);
        const kept = saved.collection.entries.find(
          (item) => item.orgUnitId === SMITH_STAFF,
        );
        assert.equal(kept.lastKnownPath, '/Schools/Smith/Staff');
        const added = saved.collection.entries.find(
          (item) => item.orgUnitId === SMITH_STUDENTS,
        );
        assert.equal(added.lastKnownPath, '/Schools/Smith/Students');
        await publish(tree(), requester);
      },
    );
    // G1: the collection rule of an assignment (default 13).
    await check(
      'G1: an ordinary role without a collection and Asset Super Admin with one answer collection-required',
      async () => {
        // Preconditions: actor G1 is a platform administrator; role G1 Ordinary and collection G1
        // exist; person G1 holds no assignment; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('g1-actor');
        const ordinary = await roleOf('G1 Ordinary', ['devices:read']);
        const person = await principal('g1-person');
        const targetCollection = await collectionOf('G1 Collection', [
          [SMITH, false],
        ]);
        await rejects(
          createAssignment(actor, person, ordinary, null, randomUUID()),
          { code: '22023', detail: 'collection-required' },
        );
        const assetRole = await builtinRole('asset-super-admin');
        await rejects(
          createAssignment(
            actor,
            person,
            assetRole,
            targetCollection,
            randomUUID(),
          ),
          { code: '22023', detail: 'collection-required' },
        );
        const created = await createAssignment(
          actor,
          person,
          assetRole,
          null,
          randomUUID(),
        );
        assignments.push(created.assignment.assignmentId);
        assert.equal(created.assignment.collectionId, null);
        assert.equal(created.assignment.roleId, assetRole);
      },
    );
    // G3: an unknown ID answers SQL NULL.
    await check(
      'G3: an unknown subject in each save and delete and an unknown create ID answer SQL NULL and change nothing',
      async () => {
        // Preconditions: actor G3 is a platform administrator; role G3, collection G3, person G3,
        // and assignment G3 exist; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('g3-actor');
        const targetRole = await roleOf('G3 Role', ['devices:read']);
        const targetCollection = await collectionOf('G3 Collection', [
          [SMITH, false],
        ]);
        const person = await principal('g3-person');
        const targetAssignment = await assignmentOf(
          person,
          targetRole,
          targetCollection,
        );
        const before = await snapshot();
        assert.equal(
          await saveRole(
            actor,
            randomUUID(),
            1,
            'G3 Saved',
            ['devices:read'],
            randomUUID(),
          ),
          null,
        );
        assert.equal(
          await deleteRole(actor, randomUUID(), 1, randomUUID()),
          null,
        );
        assert.equal(
          await saveCollection(
            actor,
            randomUUID(),
            1,
            'G3 Saved',
            [entry(SMITH)],
            randomUUID(),
          ),
          null,
        );
        assert.equal(
          await deleteCollection(actor, randomUUID(), 1, randomUUID()),
          null,
        );
        assert.equal(
          await createAssignment(
            actor,
            randomUUID(),
            targetRole,
            targetCollection,
            randomUUID(),
          ),
          null,
        );
        assert.equal(
          await createAssignment(
            actor,
            person,
            randomUUID(),
            targetCollection,
            randomUUID(),
          ),
          null,
        );
        assert.equal(
          await createAssignment(
            actor,
            person,
            targetRole,
            randomUUID(),
            randomUUID(),
          ),
          null,
        );
        assert.equal(
          await deleteAssignment(actor, randomUUID(), randomUUID()),
          null,
        );
        assert.notEqual(targetAssignment, null);
        assert.deepEqual(await snapshot(), before);
      },
    );

    // G2: the duplicate assignment.
    await check(
      'G2: the same principal, role, and collection and a second Asset Super Admin answer assignment-exists',
      async () => {
        // Preconditions: actor G2 is a platform administrator; role G2 and collection G2 exist;
        // person G2 holds the assignment, and person G2 Asset holds Asset Super Admin.
        const actor = await platformAdmin('g2-actor');
        const targetRole = await roleOf('G2 Role', ['devices:read']);
        const targetCollection = await collectionOf('G2 Collection', [
          [SMITH, false],
        ]);
        const person = await principal('g2-person');
        const created = await createAssignment(
          actor,
          person,
          targetRole,
          targetCollection,
          randomUUID(),
        );
        assignments.push(created.assignment.assignmentId);
        await rejects(
          createAssignment(
            actor,
            person,
            targetRole,
            targetCollection,
            randomUUID(),
          ),
          { code: 'P0001', detail: 'assignment-exists' },
        );
        const assetRole = await builtinRole('asset-super-admin');
        const assetPerson = await principal('g2-asset');
        const assetCreated = await createAssignment(
          actor,
          assetPerson,
          assetRole,
          null,
          randomUUID(),
        );
        assignments.push(assetCreated.assignment.assignmentId);
        await rejects(
          createAssignment(actor, assetPerson, assetRole, null, randomUUID()),
          { code: 'P0001', detail: 'assignment-exists' },
        );
      },
    );

    // B19: the assigned delete.
    await check(
      'B19: an assigned role and collection answer in-use with the assignment count, and both deletes pass after the assignments go',
      async () => {
        // Preconditions: actor B19 is a platform administrator; role B19 holds two assignments,
        // collection B19 holds one, and collection B19 Other holds one; hierarchy revision 1.
        const actor = await platformAdmin('b19-actor');
        const targetRole = await roleOf('B19 Role', ['devices:read']);
        const targetCollection = await collectionOf('B19 Collection', [
          [SMITH, false],
        ]);
        const otherCollection = await collectionOf('B19 Other', [
          [JONES, false],
        ]);
        const firstPerson = await principal('b19-first');
        const secondPerson = await principal('b19-second');
        const first = await assignmentOf(
          firstPerson,
          targetRole,
          targetCollection,
        );
        const second = await assignmentOf(
          secondPerson,
          targetRole,
          otherCollection,
        );
        const before = await snapshot();
        await rejects(deleteRole(actor, targetRole, 1, randomUUID()), {
          code: 'P0001',
          detail: 'in-use',
          hint: '2',
        });
        await rejects(
          deleteCollection(actor, targetCollection, 1, randomUUID()),
          {
            code: 'P0001',
            detail: 'in-use',
            hint: '1',
          },
        );
        assert.deepEqual(await snapshot(), before);
        await deleteAssignment(actor, first, randomUUID());
        await deleteAssignment(actor, second, randomUUID());
        const deletedRole = await deleteRole(
          actor,
          targetRole,
          1,
          randomUUID(),
        );
        assert.equal(deletedRole.affectedPrincipals, 0);
        const deletedCollection = await deleteCollection(
          actor,
          targetCollection,
          1,
          randomUUID(),
        );
        assert.equal(deletedCollection.affectedPrincipals, 0);
        assert.equal(
          await count(
            'access_roles',
            'WHERE role_id=$1 AND deleted_at IS NULL',
            [targetRole],
          ),
          0,
        );
        assert.equal(
          await count(
            'access_roles',
            'WHERE role_id=$1 AND deleted_at IS NOT NULL AND deleted_by=$2',
            [targetRole, actor],
          ),
          1,
        );
        assert.equal(
          await count(
            'org_unit_collections',
            'WHERE collection_id=$1 AND deleted_at IS NULL',
            [targetCollection],
          ),
          0,
        );
        assert.equal(
          await count(
            'org_unit_collections',
            'WHERE collection_id=$1 AND deleted_at IS NOT NULL AND deleted_by=$2',
            [targetCollection, actor],
          ),
          1,
        );
      },
    );

    // K1: the recompute and both counters of a role save (B17).
    await check(
      'K1: a role save recomputes both holders, raises both counters by one, and leaves the non-holder alone',
      async () => {
        // Preconditions: actor K1 is a platform administrator; role K1 holds devices:read and
        // collection K1 holds Smith with descendants; holders K1 One and K1 Two hold the role, and
        // K1 Other holds nothing; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('k1-actor');
        const targetRole = await roleOf('K1 Role', ['devices:read']);
        const targetCollection = await collectionOf('K1 Collection', [
          [SMITH, true],
        ]);
        const firstHolder = await principal('k1-first');
        const secondHolder = await principal('k1-second');
        const other = await principal('k1-other');
        await assignmentOf(firstHolder, targetRole, targetCollection);
        await assignmentOf(secondHolder, targetRole, targetCollection);
        await recompute([firstHolder, secondHolder]);
        const before = {
          first: await versionOf(firstHolder),
          second: await versionOf(secondHolder),
          other: await versionOf(other),
        };
        const saved = await saveRole(
          actor,
          targetRole,
          1,
          'K1 Role',
          ['devices:read', 'devices:write'],
          randomUUID(),
        );
        assert.equal(saved.affectedPrincipals, 2);
        for (const [label, holder] of [
          ['first', firstHolder],
          ['second', secondHolder],
        ]) {
          const after = await versionOf(holder);
          assert.equal(
            after.permission_version,
            before[label].permission_version + 1,
            `${label} permission version`,
          );
          assert.equal(
            after.scope_revision,
            before[label].scope_revision + 1,
            `${label} scope revision`,
          );
          assert.deepEqual(
            (await scopePaths(holder, 'devices:write')).map(
              (row) => row.org_unit_path,
            ),
            [
              '/Schools/Smith',
              '/Schools/Smith/Staff',
              '/Schools/Smith/Students',
            ],
          );
          assert.deepEqual(
            (await scopePaths(holder, 'devices:read')).map(
              (row) => row.org_unit_path,
            ),
            [
              '/Schools/Smith',
              '/Schools/Smith/Staff',
              '/Schools/Smith/Students',
            ],
          );
        }
        assert.deepEqual(await versionOf(other), before.other);
      },
    );

    // K2: the collection and assignment effects (B17).
    await check(
      'K2: a collection save moves the holder rows, an assignment create adds them and a delete removes them, and a role or collection create changes no principal',
      async () => {
        // Preconditions: actor K2 is a platform administrator; role K2 holds devices:read with
        // collection K2 at Smith, and the holder holds it; role K2 Second holds users:read with
        // collection K2 Second at Smith; half K2 holds nothing.
        const actor = await platformAdmin('k2-actor');
        const expectStep = async (principalId, prior) =>
          assert.deepEqual(await versionOf(principalId), {
            ...prior,
            permission_version: prior.permission_version + 1,
            scope_revision: prior.scope_revision + 1,
          });
        const targetRole = await roleOf('K2 Role', ['devices:read']);
        const targetCollection = await collectionOf('K2 Collection', [
          [SMITH, false],
        ]);
        const holder = await principal('k2-holder');
        await assignmentOf(holder, targetRole, targetCollection);
        await recompute([holder]);
        const holderBefore = await versionOf(holder);
        const saved = await saveCollection(
          actor,
          targetCollection,
          1,
          'K2 Collection',
          [entry(JONES, true)],
          randomUUID(),
        );
        assert.equal(saved.affectedPrincipals, 1);
        assert.deepEqual(
          (await scopePaths(holder, 'devices:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Jones', '/Schools/Jones/Students'],
        );
        await expectStep(holder, holderBefore);
        const secondRole = await roleOf('K2 Second', ['users:read']);
        const secondCollection = await collectionOf('K2 Second Collection', [
          [SMITH, false],
        ]);
        const secondPerson = await principal('k2-second');
        const secondBefore = await versionOf(secondPerson);
        const created = await createAssignment(
          actor,
          secondPerson,
          secondRole,
          secondCollection,
          randomUUID(),
        );
        assignments.push(created.assignment.assignmentId);
        assert.equal(created.affectedPrincipals, 1);
        assert.deepEqual(
          (await scopePaths(secondPerson, 'users:read')).map(
            (row) => row.org_unit_path,
          ),
          ['/Schools/Smith'],
        );
        await expectStep(secondPerson, secondBefore);
        const secondBeforeDelete = await versionOf(secondPerson);
        const deleted = await deleteAssignment(
          actor,
          created.assignment.assignmentId,
          randomUUID(),
        );
        assert.equal(deleted.affectedPrincipals, 1);
        assert.deepEqual(await scopePaths(secondPerson, 'users:read'), []);
        await expectStep(secondPerson, secondBeforeDelete);
        const before = await snapshot();
        const createdRole = await createRole(
          actor,
          'K2 Created Role',
          ['jobs:read'],
          randomUUID(),
        );
        roles.push(createdRole.role.roleId);
        const createdCollection = await createCollection(
          actor,
          'K2 Created Collection',
          [entry(SMITH)],
          randomUUID(),
        );
        collections.push(createdCollection.collection.collectionId);
        assert.deepEqual((await snapshot()).principals, before.principals);
      },
    );

    // C6: Audit card 6, the soft delete of access roles, collections, and assignments.
    await check(
      'C6 S1: a role removal keeps the row with deleted_at and deleted_by, and its role-changed event names the actor',
      async () => {
        // Preconditions: actor C6 S1 is a platform administrator; role C6 S1 exists at revision 1.
        const actor = await platformAdmin('c6-s1-actor');
        const correlationId = randomUUID();
        const created = await createRole(
          actor,
          'C6 S1 Role',
          ['devices:read'],
          randomUUID(),
        );
        const roleId = created.role.roleId;
        roles.push(roleId);
        const deleted = await deleteRole(actor, roleId, 1, correlationId);
        assert.ok(deleted.receiptId);
        const row = (
          await sql(
            'SELECT name,deleted_at,deleted_by FROM cc.access_roles WHERE role_id=$1',
            [roleId],
          )
        ).rows[0];
        assert.ok(row, 'the removed role row is kept');
        assert.equal(row.name, 'C6 S1 Role');
        assert.notEqual(row.deleted_at, null);
        assert.equal(row.deleted_by, actor);
        assert.deepEqual(
          (
            await sql(
              'SELECT actor_id,event,target_id FROM cc.security_events WHERE correlation_id=$1',
              [correlationId],
            )
          ).rows,
          [{ actor_id: actor, event: 'role-changed', target_id: roleId }],
        );
      },
    );
    await check(
      'C6 S2: a save, a second delete, or a new assignment of a stamped role answers SQL NULL, and a new role with the same name saves',
      async () => {
        // Preconditions: actor C6 S2 is a platform administrator; role C6 S2, collection C6 S2,
        // and person C6 S2 exist.
        const actor = await platformAdmin('c6-s2-actor');
        const created = await createRole(
          actor,
          'C6 S2 Role',
          ['devices:read'],
          randomUUID(),
        );
        const roleId = created.role.roleId;
        roles.push(roleId);
        const collectionId = await collectionOf('C6 S2 Collection', [
          [SMITH, false],
        ]);
        const person = await principal('c6-s2-person');
        assert.ok(await deleteRole(actor, roleId, 1, randomUUID()));
        const row = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_roles WHERE role_id=$1',
            [roleId],
          )
        ).rows[0];
        assert.ok(row?.deleted_at, 'the removed role row is kept and stamped');
        assert.equal(row.deleted_by, actor);
        assert.equal(
          await saveRole(
            actor,
            roleId,
            1,
            'C6 S2 Renamed',
            ['devices:read'],
            randomUUID(),
          ),
          null,
        );
        assert.equal(await deleteRole(actor, roleId, 1, randomUUID()), null);
        assert.equal(
          await createAssignment(
            actor,
            person,
            roleId,
            collectionId,
            randomUUID(),
          ),
          null,
        );
        const replacement = await createRole(
          actor,
          'C6 S2 Role',
          ['devices:read'],
          randomUUID(),
        );
        roles.push(replacement.role.roleId);
        assert.notEqual(replacement.role.roleId, roleId);
        assert.equal(replacement.role.revision, 1);
        assert.equal(
          await count(
            'access_roles',
            'WHERE lower(name)=lower($1) AND deleted_at IS NULL',
            ['C6 S2 Role'],
          ),
          1,
        );
      },
    );
    await check(
      'C6 S3: a collection removal keeps the row and its entries, and a new collection with the same name saves',
      async () => {
        // Preconditions: actor C6 S3 is a platform administrator; collection C6 S3 exists.
        const actor = await platformAdmin('c6-s3-actor');
        const created = await createCollection(
          actor,
          'C6 S3 Collection',
          [entry(SMITH)],
          randomUUID(),
        );
        const collectionId = created.collection.collectionId;
        collections.push(collectionId);
        const correlationId = randomUUID();
        const deleted = await deleteCollection(
          actor,
          collectionId,
          1,
          correlationId,
        );
        assert.ok(deleted.receiptId);
        const row = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.org_unit_collections WHERE collection_id=$1',
            [collectionId],
          )
        ).rows[0];
        assert.ok(
          row?.deleted_at,
          'the removed collection row is kept and stamped',
        );
        assert.equal(row.deleted_by, actor);
        assert.equal(
          await count('org_unit_collection_entries', 'WHERE collection_id=$1', [
            collectionId,
          ]),
          1,
        );
        const replacement = await createCollection(
          actor,
          'C6 S3 Collection',
          [entry(SMITH)],
          randomUUID(),
        );
        collections.push(replacement.collection.collectionId);
        assert.notEqual(replacement.collection.collectionId, collectionId);
        assert.equal(replacement.collection.revision, 1);
      },
    );
    await check(
      'C6 S4: a new assignment of a stamped collection answers SQL NULL, and cc.publish_org_units writes no path into its entries',
      async () => {
        // Preconditions: actor C6 S4 is a platform administrator; role C6 S4, live collection
        // C6 S4 Live, stamped collection C6 S4 Stamped, and person C6 S4 exist; hierarchy
        // revision 1, 512 units at /Schools/Smith.
        const actor = await platformAdmin('c6-s4-actor');
        const roleId = await roleOf('C6 S4 Role', ['devices:read']);
        const liveCollection = await collectionOf('C6 S4 Live', [
          [SMITH, false],
        ]);
        const stampedCollection = await collectionOf('C6 S4 Stamped', [
          [SMITH, false],
        ]);
        const person = await principal('c6-s4-person');
        assert.ok(
          await deleteCollection(actor, stampedCollection, 1, randomUUID()),
        );
        const row = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.org_unit_collections WHERE collection_id=$1',
            [stampedCollection],
          )
        ).rows[0];
        assert.ok(
          row?.deleted_at,
          'the removed collection row is kept and stamped',
        );
        assert.equal(row.deleted_by, actor);
        assert.equal(
          await createAssignment(
            actor,
            person,
            roleId,
            stampedCollection,
            randomUUID(),
          ),
          null,
        );
        const renamed = tree().map((unit) =>
          unit.orgUnitPath === '/Schools/Smith' ||
          unit.orgUnitPath.startsWith('/Schools/Smith/')
            ? {
                ...unit,
                orgUnitPath: unit.orgUnitPath.replace(
                  '/Schools/Smith',
                  '/Schools/Smith Moved',
                ),
              }
            : unit,
        );
        await publish(renamed, actor);
        assert.deepEqual(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
              [stampedCollection, SMITH],
            )
          ).rows,
          [{ last_known_path: '/Schools/Smith' }],
        );
        assert.deepEqual(
          (
            await sql(
              'SELECT last_known_path FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
              [liveCollection, SMITH],
            )
          ).rows,
          [{ last_known_path: '/Schools/Smith Moved' }],
        );
        await publish(tree(), actor);
      },
    );
    await check(
      'C6 S5: an assignment removal keeps the row, drops coverage and scope paths, and the same principal, role, and collection assign again',
      async () => {
        // Preconditions: actor C6 S5 is a platform administrator; role C6 S5, collection C6 S5
        // at the root with descendants, and person C6 S5 exist; hierarchy revision 1, 512 units.
        const actor = await platformAdmin('c6-s5-actor');
        const roleId = await roleOf('C6 S5 Role', ['devices:read']);
        const collectionId = await collectionOf('C6 S5 Collection', [
          ['03ph8a2z1root', true],
        ]);
        const person = await principal('c6-s5-person');
        const created = await createAssignment(
          actor,
          person,
          roleId,
          collectionId,
          randomUUID(),
        );
        const assignmentId = created.assignment.assignmentId;
        assignments.push(assignmentId);
        const beforeVersion = (await versionOf(person)).permission_version;
        const coverageBefore = (
          await sql('SELECT cc.asset_coverage($1,$2,$3) AS result', [
            person,
            beforeVersion,
            'devices:read',
          ])
        ).rows[0].result;
        assert.equal(coverageBefore, 'scoped');
        assert.equal(
          (
            await sql('SELECT cc.asset_covers_domain($1,$2,$3) AS result', [
              person,
              beforeVersion,
              'devices:read',
            ])
          ).rows[0].result,
          true,
        );
        assert.ok((await scopePaths(person, 'devices:read')).length > 0);
        const deleted = await deleteAssignment(
          actor,
          assignmentId,
          randomUUID(),
        );
        assert.equal(deleted.affectedPrincipals, 1);
        const row = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_assignments WHERE assignment_id=$1',
            [assignmentId],
          )
        ).rows[0];
        assert.ok(
          row?.deleted_at,
          'the removed assignment row is kept and stamped',
        );
        assert.equal(row.deleted_by, actor);
        const afterVersion = (await versionOf(person)).permission_version;
        assert.equal(afterVersion, beforeVersion + 1);
        assert.equal(
          (
            await sql('SELECT cc.asset_coverage($1,$2,$3) AS result', [
              person,
              afterVersion,
              'devices:read',
            ])
          ).rows[0].result,
          null,
        );
        assert.equal(
          (
            await sql('SELECT cc.asset_covers_domain($1,$2,$3) AS result', [
              person,
              afterVersion,
              'devices:read',
            ])
          ).rows[0].result,
          false,
        );
        assert.deepEqual(await scopePaths(person, 'devices:read'), []);
        assert.equal(
          await count('access_scope_paths', 'WHERE assignment_id=$1', [
            assignmentId,
          ]),
          0,
        );
        const again = await createAssignment(
          actor,
          person,
          roleId,
          collectionId,
          randomUUID(),
        );
        assignments.push(again.assignment.assignmentId);
        assert.notEqual(again.assignment.assignmentId, assignmentId);
        assert.equal(
          await count(
            'access_assignments',
            'WHERE principal_id=$1 AND role_id=$2 AND collection_id=$3',
            [person, roleId, collectionId],
          ),
          2,
        );
        assert.equal(
          await count(
            'access_assignments',
            'WHERE principal_id=$1 AND role_id=$2 AND collection_id=$3 AND deleted_at IS NULL',
            [person, roleId, collectionId],
          ),
          1,
        );
      },
    );
    await check(
      'C6 S6: the in-use guards count only live assignments and both deletes stamp their rows after the live assignments go',
      async () => {
        // Preconditions: actor C6 S6 is a platform administrator; role C6 S6, collection C6 S6,
        // and persons C6 S6 First and C6 S6 Second exist.
        const actor = await platformAdmin('c6-s6-actor');
        const roleId = await roleOf('C6 S6 Role', ['devices:read']);
        const collectionId = await collectionOf('C6 S6 Collection', [
          [SMITH, false],
        ]);
        const firstPerson = await principal('c6-s6-first');
        const secondPerson = await principal('c6-s6-second');
        const first = await createAssignment(
          actor,
          firstPerson,
          roleId,
          collectionId,
          randomUUID(),
        );
        const second = await createAssignment(
          actor,
          secondPerson,
          roleId,
          collectionId,
          randomUUID(),
        );
        const firstId = first.assignment.assignmentId;
        const secondId = second.assignment.assignmentId;
        assignments.push(firstId, secondId);
        await deleteAssignment(actor, firstId, randomUUID());
        const stamped = (
          await sql(
            'SELECT deleted_at,deleted_by FROM cc.access_assignments WHERE assignment_id=$1',
            [firstId],
          )
        ).rows[0];
        assert.ok(
          stamped?.deleted_at,
          'the removed assignment row is kept and stamped',
        );
        assert.equal(stamped.deleted_by, actor);
        await rejects(deleteRole(actor, roleId, 1, randomUUID()), {
          code: 'P0001',
          detail: 'in-use',
          hint: '1',
        });
        await rejects(deleteCollection(actor, collectionId, 1, randomUUID()), {
          code: 'P0001',
          detail: 'in-use',
          hint: '1',
        });
        await deleteAssignment(actor, secondId, randomUUID());
        assert.equal(
          (await deleteRole(actor, roleId, 1, randomUUID())).affectedPrincipals,
          0,
        );
        assert.equal(
          (await deleteCollection(actor, collectionId, 1, randomUUID()))
            .affectedPrincipals,
          0,
        );
        assert.equal(
          await count(
            'access_roles',
            'WHERE role_id=$1 AND deleted_at IS NOT NULL AND deleted_by=$2',
            [roleId, actor],
          ),
          1,
        );
        assert.equal(
          await count(
            'org_unit_collections',
            'WHERE collection_id=$1 AND deleted_at IS NOT NULL AND deleted_by=$2',
            [collectionId, actor],
          ),
          1,
        );
      },
    );
    await check(
      'C6 S7: a hard delete of a role with a role action, a collection with an entry, or an assignment with a scope path fails for the migration role',
      async () => {
        // Preconditions: actor C6 S7 is a platform administrator; role C6 S7 with devices:read,
        // collection C6 S7 with Smith, person C6 S7, and assignment C6 S7 exist.
        const actor = await platformAdmin('c6-s7-actor');
        const roleId = await roleOf('C6 S7 Role', ['devices:read']);
        await rejects(
          sql('DELETE FROM cc.access_roles WHERE role_id=$1', [roleId]),
          { code: '23503' },
        );
        assert.equal(
          await count('access_roles', 'WHERE role_id=$1', [roleId]),
          1,
        );
        assert.equal(
          await count('access_role_actions', 'WHERE role_id=$1', [roleId]),
          1,
        );
        const collectionId = await collectionOf('C6 S7 Collection', [
          [SMITH, false],
        ]);
        await rejects(
          sql('DELETE FROM cc.org_unit_collections WHERE collection_id=$1', [
            collectionId,
          ]),
          { code: '23503' },
        );
        assert.equal(
          await count('org_unit_collections', 'WHERE collection_id=$1', [
            collectionId,
          ]),
          1,
        );
        assert.equal(
          await count('org_unit_collection_entries', 'WHERE collection_id=$1', [
            collectionId,
          ]),
          1,
        );
        const person = await principal('c6-s7-person');
        const created = await createAssignment(
          actor,
          person,
          roleId,
          collectionId,
          randomUUID(),
        );
        const assignmentId = created.assignment.assignmentId;
        assignments.push(assignmentId);
        assert.ok(
          (await count('access_scope_paths', 'WHERE assignment_id=$1', [
            assignmentId,
          ])) > 0,
        );
        await rejects(
          sql('DELETE FROM cc.access_assignments WHERE assignment_id=$1', [
            assignmentId,
          ]),
          { code: '23503' },
        );
        assert.equal(
          await count('access_assignments', 'WHERE assignment_id=$1', [
            assignmentId,
          ]),
          1,
        );
      },
    );

    // R1: the receipt of each successful call (scope item 7).
    await check(
      'R1: each successful call of the eight saves writes exactly one receipt with the fields of scope item 7',
      async () => {
        // Preconditions: actor R1 is a platform administrator and holder R1 is an ordinary person;
        // hierarchy revision 1, 512 units.
        const actor = await platformAdmin('r1-actor');
        const { calls, holder } = await successRun(actor, 'R1');
        const receipts = (
          await sql(
            'SELECT * FROM cc.access_definition_changes WHERE actor_id=$1',
            [actor],
          )
        ).rows;
        assert.equal(receipts.length, 8);
        for (const [subject, kind, call, subjectId] of calls) {
          const row = receipts.find((item) => item.id === call.receiptId);
          assert.ok(row, `${subject} ${kind} receipt`);
          assert.equal(row.correlation_id, call.correlationId);
          assert.equal(row.subject, subject);
          assert.equal(row.subject_id, subjectId);
          assert.equal(
            row.affected_principals.length,
            kind === 'save' || subject === 'assignment' ? 1 : 0,
          );
          if (row.affected_principals.length)
            assert.equal(row.affected_principals[0], holder);
          if (kind === 'create') {
            assert.equal(row.previous, null);
            assert.notEqual(row.next, null);
          } else if (kind === 'save') {
            assert.notEqual(row.previous, null);
            assert.equal(
              Number(row.next.revision),
              Number(row.previous.revision) + 1,
            );
          } else {
            assert.notEqual(row.previous, null);
            assert.equal(row.next, null);
          }
        }
      },
    );

    // E1: the event of each successful call (scope item 7).
    await check(
      'E1: each successful call of the eight saves writes exactly one event of its subject',
      async () => {
        // Preconditions: actor E1 is a platform administrator and holder E1 is an ordinary person;
        // hierarchy revision 1, 512 units.
        const actor = await platformAdmin('e1-actor');
        const { calls } = await successRun(actor, 'E1');
        const events = (
          await sql('SELECT * FROM cc.security_events WHERE actor_id=$1', [
            actor,
          ])
        ).rows;
        assert.equal(events.length, 8);
        for (const [subject, kind, call, subjectId] of calls) {
          const rows = events.filter(
            (item) => item.correlation_id === call.correlationId,
          );
          assert.equal(rows.length, 1, `${subject} ${kind} event`);
          assert.equal(rows[0].event, `${subject}-changed`);
          assert.equal(rows[0].target_id, subjectId);
          assert.deepEqual(rows[0].resource_scope, { kind: 'platform' });
        }
      },
    );

    // L1: the E4 limits.
    await check(
      'L1: the next role, collection, and assignment creates pass at one below each limit, the following ones answer limit-reached, and a 501st entry answers limit-reached on collection create and save after 500 entries pass',
      async () => {
        // Preconditions: actor L1 is a platform administrator; person L1 holds no assignment; the
        // role and collection counts are raised to one below each limit with migrator INSERTs;
        // hierarchy revision 1, 512 units.
        const actor = await platformAdmin('l1-actor');
        const person = await principal('l1-person');
        // The entry cap runs while the customer holds far fewer than 500 collections, so only the
        // entry guard can answer. The 500-entry create and save are the valid boundary controls.
        const entriesOf = (size) =>
          GENERATED.slice(0, size).map((unit) => entry(unit.orgUnitId));
        const entryLimit = entriesOf(ACCESS_LIMITS.entries);
        const entryOver = entriesOf(ACCESS_LIMITS.entries + 1);
        const boundary = await createCollection(
          actor,
          'L1 Entries Boundary',
          entryLimit,
          randomUUID(),
        );
        collections.push(boundary.collection.collectionId);
        assert.equal(boundary.collection.entries.length, ACCESS_LIMITS.entries);
        const edited = await collectionOf('L1 Entries Save', [[SMITH, false]]);
        const boundarySave = await saveCollection(
          actor,
          edited,
          1,
          'L1 Entries Save',
          entryLimit,
          randomUUID(),
        );
        assert.equal(
          boundarySave.collection.entries.length,
          ACCESS_LIMITS.entries,
        );
        await rejects(
          saveCollection(
            actor,
            edited,
            2,
            'L1 Entries Save',
            entryOver,
            randomUUID(),
          ),
          { code: 'P0001', detail: 'limit-reached' },
        );
        await rejects(
          createCollection(actor, 'L1 Entries', entryOver, randomUUID()),
          { code: 'P0001', detail: 'limit-reached' },
        );
        const roleTarget = ACCESS_LIMITS.roles - 1;
        const collectionTarget = ACCESS_LIMITS.collections - 1;
        const fixtureRoles =
          roleTarget -
          (await count('access_roles', 'WHERE deleted_at IS NULL'));
        assert.ok(fixtureRoles > 0);
        const insertedRoles = await sql(
          `INSERT INTO cc.access_roles(role_id,name)
            SELECT gen_random_uuid(),'L1 Fixture Role '||n FROM generate_series(1,$1) AS n
            RETURNING role_id`,
          [fixtureRoles],
        );
        roles.push(...insertedRoles.rows.map((row) => row.role_id));
        const fixtureCollections =
          collectionTarget -
          (await count(
            'org_unit_collections',
            'WHERE customer_id=$1 AND deleted_at IS NULL',
            [customer],
          ));
        assert.ok(fixtureCollections > 0);
        const insertedCollections = await sql(
          `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name)
            SELECT gen_random_uuid(),$1,'L1 Fixture Collection '||n
            FROM generate_series(1,$2) AS n RETURNING collection_id`,
          [customer, fixtureCollections],
        );
        collections.push(
          ...insertedCollections.rows.map((row) => row.collection_id),
        );
        assert.equal(
          await count('access_roles', 'WHERE deleted_at IS NULL'),
          roleTarget,
        );
        assert.equal(
          await count(
            'org_unit_collections',
            'WHERE customer_id=$1 AND deleted_at IS NULL',
            [customer],
          ),
          collectionTarget,
        );
        const assignmentRole = insertedRoles.rows[0].role_id;
        for (let index = 0; index < 49; index++)
          await assignmentOf(
            person,
            assignmentRole,
            insertedCollections.rows[index].collection_id,
          );
        const createdRole = await createRole(
          actor,
          'L1 Role',
          ['devices:read'],
          randomUUID(),
        );
        roles.push(createdRole.role.roleId);
        assert.equal(createdRole.role.revision, 1);
        await rejects(
          createRole(actor, 'L1 Role Two', ['devices:read'], randomUUID()),
          { code: 'P0001', detail: 'limit-reached' },
        );
        const createdCollection = await createCollection(
          actor,
          'L1 Collection',
          [entry(SMITH)],
          randomUUID(),
        );
        collections.push(createdCollection.collection.collectionId);
        await rejects(
          createCollection(
            actor,
            'L1 Collection Two',
            [entry(SMITH)],
            randomUUID(),
          ),
          { code: 'P0001', detail: 'limit-reached' },
        );
        const createdAssignment = await createAssignment(
          actor,
          person,
          assignmentRole,
          insertedCollections.rows[49].collection_id,
          randomUUID(),
        );
        assignments.push(createdAssignment.assignment.assignmentId);
        await rejects(
          createAssignment(
            actor,
            person,
            assignmentRole,
            insertedCollections.rows[50].collection_id,
            randomUUID(),
          ),
          { code: 'P0001', detail: 'limit-reached' },
        );
      },
    );

    // A3: the privileges of the runtime role and of an outside role (scope item 9).
    await check(
      'A3: the runtime role executes the eight saves and reads the six tables, an outside role gets 42501, and the runtime role holds no write grant',
      async () => {
        // Preconditions: the runtime role cc-app; actor A3 is a platform administrator; hierarchy revision 1, 512 units.
        assert.equal(role, 'cc-app');
        for (const table of [
          'asset_actions',
          'access_roles',
          'access_role_actions',
          'org_unit_collections',
          'org_unit_collection_entries',
          'access_assignments',
        ])
          await runtime.query(`SELECT count(*) FROM cc.${table}`);
        const actor = await platformAdmin('a3-actor');
        const targetRole = await roleOf('A3 Role', ['devices:read']);
        const targetCollection = await collectionOf('A3 Collection', [
          [SMITH, false],
        ]);
        const person = await principal('a3-person');
        const targetAssignment = await assignmentOf(
          person,
          targetRole,
          targetCollection,
        );
        // A null correlation answers 22023, so the function runs and the call writes nothing.
        for (const [name, values] of eightCalls(
          actor,
          targetRole,
          targetCollection,
          targetAssignment,
          null,
        ))
          await rejects(saveCall(name, values), { code: '22023' }).catch(
            (error) => {
              throw new Error(`${name}: ${error.message}`);
            },
          );
        const before = await snapshot();
        for (const table of [
          'asset_actions',
          'access_roles',
          'access_role_actions',
          'org_unit_collections',
          'org_unit_collection_entries',
          'access_assignments',
          'access_definition_changes',
        ])
          await rejects(
            runtime.query(
              table === 'access_definition_changes'
                ? 'SELECT count(*) FROM cc.access_definition_changes'
                : `INSERT INTO cc.${table} DEFAULT VALUES`,
            ),
            { code: '42501' },
          ).catch((error) => {
            throw new Error(`${table}: ${error.message}`);
          });
        // An outside role with schema usage but no function grant is refused by each save.
        const outsiderName = `cc-s1b4-outsider-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE "${outsiderName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${outsiderName}"`,
          );
          await adminSession.query(
            `GRANT USAGE ON SCHEMA cc TO "${outsiderName}"`,
          );
          outsider = await connect(outsiderName, 'cc-app');
          for (const [name, values] of eightCalls(
            actor,
            targetRole,
            targetCollection,
            targetAssignment,
            randomUUID(),
          )) {
            const denied = await rejects(
              answer(
                outsider,
                `SELECT cc.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
                values,
              ),
              { code: '42501' },
            );
            assert.match(
              denied.message,
              new RegExp(`permission denied for function ${name}`),
              name,
            );
          }
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM "${outsiderName}"`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM "${outsiderName}"`,
            );
            await adminSession.query(`DROP ROLE "${outsiderName}"`);
          }
          const remaining = (
            await adminSession.query(
              'SELECT rolname FROM pg_roles WHERE rolname=$1',
              [outsiderName],
            )
          ).rowCount;
          assert.equal(remaining, 0, 'the temporary role remains');
          await close(adminSession);
        }
        assert.deepEqual(await snapshot(), before);
      },
    );
  } finally {
    // The checks delete the rows they add and restore the rows they change. Security events are
    // append-only and stay (eng-lead ruling P4).
    await sql(
      'DELETE FROM cc.access_definition_changes WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.access_assignments WHERE principal_id=ANY($1::uuid[]) OR assignment_id=ANY($2::uuid[])',
      [principals, assignments],
    );
    await sql(
      'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
    await sql(
      'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
    await sql(
      'DELETE FROM cc.access_role_actions WHERE role_id=ANY($1::uuid[])',
      [roles],
    );
    await sql('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
      roles,
    ]);
    await sql(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.application_access_changes WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    for (const unit of saved.units)
      await sql(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
          VALUES($1,$2,$3,$4,$5,$6)`,
        [
          unit.customer_id,
          unit.org_unit_id,
          unit.org_unit_path,
          unit.parent_org_unit_id,
          unit.name,
          unit.observed_at,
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
    // A successful run leaves no receipt of this suite behind. Security events are kept.
    const remainingChanges = await count(
      'access_definition_changes',
      'WHERE actor_id=ANY($1::uuid[])',
      [principals],
    );
    if (remainingChanges)
      failures.push(`cleanup: ${remainingChanges} access receipts remain`);
  }

  if (failures.length) throw new Error(`access saves: ${failures.join(' | ')}`);
  return results;
}

/** The units of baseline section 8 with example IDs, plus 501 generated units for L1. */
const SMITH = '03ph8a2z1smith';
const SMITH_STUDENTS = '03ph8a2z1students';
const SMITH_STAFF = '03ph8a2z1staff';
const JONES = '03ph8a2z1jones';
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
    orgUnitId: SMITH,
    name: 'Smith',
    orgUnitPath: '/Schools/Smith',
    parentOrgUnitId: '03ph8a2z1schools',
  },
  {
    orgUnitId: SMITH_STUDENTS,
    name: 'Students',
    orgUnitPath: '/Schools/Smith/Students',
    parentOrgUnitId: SMITH,
  },
  {
    orgUnitId: SMITH_STAFF,
    name: 'Staff',
    orgUnitPath: '/Schools/Smith/Staff',
    parentOrgUnitId: SMITH,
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
    parentOrgUnitId: JONES,
  },
];
const GENERATED = Array.from({ length: 501 }, (_, index) => ({
  orgUnitId: `03sav${String(index + 1).padStart(4, '0')}`,
  name: `Generated ${index + 1}`,
  orgUnitPath: `/Generated/${String(index + 1).padStart(4, '0')}`,
  parentOrgUnitId: '03ph8a2z1root',
}));
const tree = () => [...UNITS, ...GENERATED].map((unit) => ({ ...unit }));
