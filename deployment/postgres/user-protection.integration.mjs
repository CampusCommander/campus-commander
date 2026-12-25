import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {
  ASSET_ACTIONS,
  actionSchema,
  actionScopeKinds,
  assetActionIncludes,
  assetActionLabels,
  wholeDomainActions,
} from '@campus/application-contracts';
import { ROLE_DEFINITIONS } from '../operations/seed-access.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { loadMigrations, migrate } from './index.mjs';

const CATALOG_ORDER = [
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

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
const stripComments = (sql) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

/**
 * Users S4-B1: the User Password Reset permission and the protected-account facts of
 * docs/superpowers/specs/2026-12-23-user-account-actions-design.md sections 5 and 6.
 *
 * Safety-critical: later cards refuse a password reset by the answer of cc.user_protection. The
 * suite proves the catalog boundary, the role order, the role-recompute boundary, the gate, the
 * input shape, all three facts, the scope filter, the retired and inactive connection rules, the
 * migration scratch database, the privileges, and the no-write/no-lock body.
 */
export async function qualifyUserProtection({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  const savedConnection = (
    await migrator.query('SELECT * FROM cc.google_connection WHERE singleton')
  ).rows[0];
  assert.ok(
    savedConnection,
    'The user protection suite needs a Google connection.',
  );
  const customer = savedConnection.customer_id;
  const results = [];
  const failures = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const users = [];
  const credentials = [];
  const orgUnits = [];

  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRows = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows);
  const value = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]?.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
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
      if (expected.detail !== undefined && error.detail !== expected.detail)
        throw new Error(
          `detail ${error.detail} instead of ${expected.detail}: ${error.message}`,
        );
      if (expected.message && error.message !== expected.message)
        throw new Error(
          `message ${error.message} instead of ${expected.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };

  const principal = async (label, options = {}) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
       VALUES($1,$2,$3,$4,$5)`,
      [
        id,
        options.issuer ?? issuer,
        options.subject ?? `s4b1-${label}-${randomUUID()}`,
        `S4B1 ${label}`,
        options.enabled ?? true,
      ],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const district = { kind: 'district', customerId: customer };
  const grant = async (principalId, action, scope = platform) => {
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
  };
  const roleOf = async (name, actions) => {
    const id = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    roles.push(id);
    for (const action of actions)
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const collectionOf = async (name, entries = []) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    collections.push(id);
    for (const [orgUnitId, includeDescendants] of entries)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, orgUnitId, includeDescendants, customer],
      );
    return id;
  };
  const assignmentOf = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    assignments.push(id);
    return id;
  };
  const recompute = (ids) =>
    admin('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const coverage = (principalId, action, version = 1) =>
    value('SELECT cc.asset_coverage($1,$2,$3) AS result', [
      principalId,
      version,
      action,
    ]);
  const protection = (actor, version, list, client = runtime) =>
    client
      .query(
        `SELECT user_id,connection_account,google_role,campus_commander_account
         FROM cc.user_protection($1,$2,$3::jsonb) ORDER BY user_id`,
        [actor, version, list === undefined ? null : JSON.stringify(list)],
      )
      .then((answer) => answer.rows);
  const protectionOne = async (actor, userId, live, version = 1) => {
    const item = live === undefined ? { userId } : { userId, live };
    const rows = await protection(actor, version, [item]);
    return rows[0];
  };

  const scratchClients = [];
  const openScratch = async () => {
    const parameters = migrator.connectionParameters;
    const name = `cc-s4b1-${randomUUID()}`;
    const options = (user, database) => ({
      host: parameters.host,
      port: parameters.port,
      user,
      database,
      password,
      connectionTimeoutMillis: 5000,
    });
    const scratchAdminClient = new pg.Client(options('postgres', 'postgres'));
    await scratchAdminClient.connect();
    await scratchAdminClient.query(
      `CREATE DATABASE ${quote(name)} OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await scratchAdminClient.query(
      `GRANT CONNECT ON DATABASE ${quote(name)} TO "cc-app"`,
    );
    const scratchMigrator = new pg.Client(options('cc-migrator', name));
    await scratchMigrator.connect();
    const scratchRuntime = new pg.Client(options('cc-app', name));
    await scratchRuntime.connect();
    scratchClients.push(scratchAdminClient, scratchMigrator, scratchRuntime);
    return {
      admin: scratchAdminClient,
      migrator: scratchMigrator,
      runtime: scratchRuntime,
      name,
    };
  };
  const closeScratch = async (scratch) => {
    await scratch.runtime.end().catch(() => undefined);
    await scratch.migrator.end().catch(() => undefined);
    await scratch.admin
      .query(`DROP DATABASE IF EXISTS ${quote(scratch.name)} WITH (FORCE)`)
      .catch(() => undefined);
    await scratch.admin.end().catch(() => undefined);
    for (const client of [scratch.admin, scratch.migrator, scratch.runtime]) {
      const index = scratchClients.indexOf(client);
      if (index >= 0) scratchClients.splice(index, 1);
    }
  };

  const suffix = randomUUID().slice(0, 8);
  const insideId = `s4b1-inside-${suffix}`;
  const outsideId = `s4b1-outside-${suffix}`;
  const insidePath = `/S4B1-${suffix}/Inside`;
  const outsidePath = `/S4B1-${suffix}/Outside`;

  const allReader = await principal('all-reader');
  await grant(allReader, 'users:read');
  const scopedReader = await principal('scoped-reader');
  const writeOnly = await principal('write-only');
  await grant(writeOnly, 'users:write');
  const writeBulkSchemaAudit = await principal('write-bulk-schema-audit');
  for (const action of [
    'users:write',
    'users:bulk-actions',
    'users:schema-manage',
    'audit:read',
  ])
    await grant(writeBulkSchemaAudit, action);
  const disabledReader = await principal('disabled-reader', { enabled: false });
  await grant(disabledReader, 'users:read');
  const oldRoleHolder = await principal('old-role-holder');
  const seededHolder = await principal('seeded-role-holder');

  const userDefinitions = [
    [
      'email',
      'Protected.Person@Example.ORG',
      [],
      insidePath,
      false,
      false,
      null,
    ],
    [
      'alias',
      'alias.person@example.org',
      ['PROTECTED.PERSON@example.org'],
      insidePath,
      false,
      false,
      null,
    ],
    [
      'retired',
      'retired.person@example.org',
      ['RETIRED.SUBJECT@example.org'],
      insidePath,
      false,
      false,
      null,
    ],
    ['other', 'other.person@example.org', [], insidePath, false, false, null],
    ['nonedit', 'nonedit@example.org', [], insidePath, false, false, null],
    ['admin', 'admin@example.org', [], insidePath, true, false, null],
    ['delegated', 'delegated@example.org', [], insidePath, false, true, null],
    ['both', 'both@example.org', [], insidePath, true, true, null],
    [
      'plain',
      'xprotected.person@example.org',
      [],
      insidePath,
      false,
      false,
      null,
    ],
    ['removed', 'removed@example.org', [], insidePath, false, false, 'removed'],
    ['outside', 'outside@example.org', [], outsidePath, false, false, null],
    [
      'cm-enabled',
      'cm.enabled@example.org',
      [],
      insidePath,
      false,
      false,
      null,
    ],
    [
      'cm-disabled',
      'cm.disabled@example.org',
      [],
      insidePath,
      false,
      false,
      null,
    ],
    ['cm-other', 'cm.other@example.org', [], insidePath, false, false, null],
  ];
  const ids = {};
  for (const [
    key,
    email,
    aliases,
    path,
    isAdmin,
    isDelegatedAdmin,
    removed,
  ] of userDefinitions) {
    const id = `s4b1-${suffix}-${key}`;
    ids[key] = id;
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
        two_step_enrolled,is_admin,is_delegated_admin,aliases,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$9,clock_timestamp(),
         CASE WHEN $10::text='removed' THEN clock_timestamp() ELSE NULL END)`,
      [
        customer,
        id,
        email,
        path,
        key === 'admin',
        false,
        isAdmin,
        isDelegatedAdmin,
        JSON.stringify(aliases),
        removed,
      ],
    );
    users.push(id);
  }
  const accountsSubject = 'https://accounts.google.com';
  const otherIssuer = 'https://s4b1-other-issuer.example.test';
  await principal('cm-enabled', {
    issuer: accountsSubject,
    subject: ids['cm-enabled'],
  });
  await principal('cm-disabled', {
    issuer: accountsSubject,
    subject: ids['cm-disabled'],
    enabled: false,
  });
  await principal('cm-other', {
    issuer: otherIssuer,
    subject: ids['cm-other'],
  });

  await admin(
    `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,$4)`,
    [customer, insideId, insidePath, 'S4B1 Inside'],
  );
  orgUnits.push(insideId);
  await admin(
    `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,$4)`,
    [customer, outsideId, outsidePath, 'S4B1 Outside'],
  );
  orgUnits.push(outsideId);

  const insideCollection = await collectionOf('S4B1 Inside Collection', [
    [insideId, false],
  ]);

  const currentSubject = 'PROTECTED.PERSON@EXAMPLE.ORG';
  const retiredSubject = 'RETIRED.SUBJECT@EXAMPLE.ORG';
  const originalCredential = await adminRow(
    'SELECT * FROM cc.google_credentials WHERE id=$1',
    [savedConnection.credential_id],
  );
  const nextGeneration =
    (
      await adminRow(
        'SELECT COALESCE(MAX(generation),0)+1 AS generation FROM cc.google_credentials',
      )
    ).generation + 0;
  const currentCredential = randomUUID();
  const retiredCredential = randomUUID();
  await admin(
    `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      currentCredential,
      nextGeneration,
      customer,
      originalCredential.envelope === null
        ? null
        : JSON.stringify(originalCredential.envelope),
      originalCredential.client_id,
      currentSubject,
    ],
  );
  credentials.push(currentCredential);
  await admin(
    `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject,deleted_at,deleted_by)
     VALUES($1,$2,$3,NULL,$4,$5,clock_timestamp(),$6)`,
    [
      retiredCredential,
      nextGeneration + 1,
      customer,
      originalCredential.client_id,
      retiredSubject,
      allReader,
    ],
  );
  credentials.push(retiredCredential);
  await admin(
    `UPDATE cc.google_connection SET credential_id=$1,generation=$2,active=true WHERE singleton`,
    [currentCredential, nextGeneration],
  );

  try {
    await check(
      'catalog: 16 asset actions, the new action after users:bulk-actions, User Password Reset label, users:read only include, platform only, not whole-domain, and DB trigger refusal',
      async () => {
        assert.equal(ASSET_ACTIONS.length, 16);
        assert.equal(
          ASSET_ACTIONS.indexOf('users:reset-password'),
          ASSET_ACTIONS.indexOf('users:bulk-actions') + 1,
        );
        assert.deepEqual(assetActionIncludes['users:reset-password'], [
          'users:read',
        ]);
        assert.equal(
          assetActionLabels['users:reset-password'],
          'User Password Reset',
        );
        assert.equal(
          wholeDomainActions.includes('users:reset-password'),
          false,
        );
        assert.deepEqual(actionScopeKinds['users:reset-password'], [
          'platform',
        ]);
        assert.equal(
          actionSchema.safeParse('users:reset-password').success,
          true,
        );
        assert.equal(
          assetActionIncludes['users:write'].includes('users:reset-password'),
          false,
        );
        assert.equal(
          assetActionIncludes['users:bulk-actions'].includes(
            'users:reset-password',
          ),
          false,
        );
        const applicationActions = await admin(
          'SELECT action,scope_kinds FROM cc.application_actions ORDER BY action',
        );
        assert.equal(applicationActions.length, 30);
        assert.deepEqual(
          applicationActions.find(
            (row) => row.action === 'users:reset-password',
          ).scope_kinds,
          ['platform'],
        );
        const assetActions = await admin(
          'SELECT action,includes,whole_domain FROM cc.asset_actions ORDER BY action',
        );
        assert.equal(assetActions.length, 16);
        assert.deepEqual(
          assetActions.map((row) => row.action),
          [...ASSET_ACTIONS].sort(),
        );
        for (const row of assetActions) {
          assert.deepEqual(
            row.includes,
            assetActionIncludes[row.action],
            `includes of ${row.action}`,
          );
          assert.equal(
            row.whole_domain,
            wholeDomainActions.includes(row.action),
            `whole_domain of ${row.action}`,
          );
        }
        const newRow = assetActions.find(
          (row) => row.action === 'users:reset-password',
        );
        assert.deepEqual(newRow.includes, ['users:read']);
        assert.equal(newRow.whole_domain, false);
        await rejects(grant(writeOnly, 'users:reset-password', district), {
          code: 'P0001',
          message: 'The action does not support this resource scope.',
        });
      },
    );

    await check(
      'role answer: 16 permissions in the 091 order, with users:reset-password and users:export between users:bulk-actions and jobs:read',
      async () => {
        const roleId = await roleOf('S4B1 Order Role', CATALOG_ORDER);
        const answer = (
          await adminRow('SELECT cc.access_role_answer($1) AS answer', [roleId])
        ).answer;
        assert.deepEqual(answer.permissions, CATALOG_ORDER);
        assert.equal(
          answer.permissions.indexOf('users:reset-password'),
          answer.permissions.indexOf('users:bulk-actions') + 1,
        );
        assert.equal(
          answer.permissions.indexOf('users:export'),
          answer.permissions.indexOf('users:reset-password') + 1,
        );
      },
    );

    await check(
      'migration: Platform Admin and Asset Super Admin hold no role action; 087 writes no grant, role action, or assignment; without a Google connection the answer holds no row',
      async () => {
        const builtins = await admin(
          'SELECT role_id,builtin FROM cc.access_roles WHERE builtin IS NOT NULL ORDER BY builtin',
        );
        assert.equal(builtins.length, 2);
        for (const builtin of builtins) {
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.access_role_actions WHERE role_id=$1',
                [builtin.role_id],
              )
            ).count,
            0,
          );
          const answer = (
            await adminRow('SELECT cc.access_role_answer($1) AS answer', [
              builtin.role_id,
            ])
          ).answer;
          assert.deepEqual(answer.permissions, []);
        }
        const scratch = await openScratch();
        try {
          const migrations = await loadMigrations();
          await migrate(scratch.migrator, {
            runtimeRole: 'cc-app',
            migrations,
          });
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.google_connection',
              )
            ).rows[0].count,
            0,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.access_role_actions',
              )
            ).rows[0].count,
            0,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.access_assignments',
              )
            ).rows[0].count,
            0,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.application_grants',
              )
            ).rows[0].count,
            0,
          );
          const reader = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [
              reader,
              issuer,
              `s4b1-scratch-${randomUUID()}`,
              'S4B1 scratch reader',
            ],
          );
          await scratch.migrator.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:read','{"kind":"platform"}'::jsonb)`,
            [reader],
          );
          const rows = (
            await scratch.runtime.query(
              `SELECT user_id,connection_account,google_role,campus_commander_account
               FROM cc.user_protection($1,1,$2::jsonb)`,
              [reader, JSON.stringify([{ userId: 's4b1-unseen' }])],
            )
          ).rows;
          assert.deepEqual(rows, []);
          const empty = (
            await scratch.runtime.query(
              'SELECT * FROM cc.user_protection($1,1,$2::jsonb)',
              [reader, '[]'],
            )
          ).rows;
          assert.deepEqual(empty, []);
        } finally {
          await closeScratch(scratch);
        }
      },
    );

    await check(
      'seeded roles: Building Technician and Tech Lead lack User Password Reset and their coverage of the new action is NULL',
      async () => {
        for (const definition of ROLE_DEFINITIONS)
          assert.equal(
            definition.permissions.includes('users:reset-password'),
            false,
            definition.name,
          );
        for (const definition of ROLE_DEFINITIONS) {
          const roleId = await roleOf(
            `S4B1 ${definition.name} ${suffix}`,
            definition.permissions,
          );
          await assignmentOf(seededHolder, roleId, insideCollection);
        }
        await recompute([seededHolder]);
        assert.equal(
          await coverage(seededHolder, 'users:reset-password'),
          null,
        );
      },
    );

    await check(
      'scope: a role with User Password Reset gives scoped User Read and scoped User Password Reset, and NULL User Write',
      async () => {
        const roleId = await roleOf('S4B1 Reset Role', [
          'users:reset-password',
        ]);
        await assignmentOf(scopedReader, roleId, insideCollection);
        await recompute([scopedReader]);
        assert.equal(await coverage(scopedReader, 'users:read'), 'scoped');
        assert.equal(
          await coverage(scopedReader, 'users:reset-password'),
          'scoped',
        );
        assert.equal(await coverage(scopedReader, 'users:write'), null);
      },
    );

    await check(
      'old role and grants: User Write alone, User Write + User Bulk Actions + User Schema Manage + Audit, and an old custom role with those actions give NULL coverage of the new action',
      async () => {
        assert.equal(await coverage(writeOnly, 'users:reset-password'), null);
        assert.equal(
          await coverage(writeBulkSchemaAudit, 'users:reset-password'),
          null,
        );
        const roleId = await roleOf('S4B1 Old Role', [
          'users:write',
          'users:bulk-actions',
          'users:schema-manage',
        ]);
        await assignmentOf(oldRoleHolder, roleId, insideCollection);
        await recompute([oldRoleHolder]);
        assert.equal(
          await coverage(oldRoleHolder, 'users:reset-password'),
          null,
        );
        assert.equal(
          (
            await admin(
              'SELECT 1 FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2',
              [oldRoleHolder, 'users:reset-password'],
            )
          ).length,
          0,
        );
      },
    );

    await check(
      'gate: disabled person, old permission version, no User Read, and unknown person take 42501 before input validation',
      async () => {
        await rejects(protection(disabledReader, 1, [{ userId: ids.email }]), {
          code: '42501',
          message: 'User read authority is required.',
        });
        await rejects(protection(disabledReader, 1, { bad: true }), {
          code: '42501',
          message: 'User read authority is required.',
        });
        await rejects(protection(scopedReader, 2, [{ userId: ids.email }]), {
          code: '42501',
          detail: 'permission-version',
        });
        await rejects(protection(scopedReader, 2, { bad: true }), {
          code: '42501',
          detail: 'permission-version',
        });
        await rejects(protection(writeOnly, 1, [{ userId: ids.email }]), {
          code: '42501',
          message: 'User read authority is required.',
        });
        await rejects(protection(randomUUID(), 1, [{ userId: ids.email }]), {
          code: '42501',
          message: 'User read authority is required.',
        });
      },
    );

    await check(
      'input: shape, size, key, userId, duplicate, and live validation raise 22023 without naming an id',
      async () => {
        const marker = `s4b1-secret-${suffix}`;
        const live = () => ({
          primaryEmail: 'live@example.org',
          aliases: [],
          nonEditableAliases: [],
          isAdmin: false,
          isDelegatedAdmin: false,
          hasAdminRole: false,
        });
        const expectInput = async (value, text = marker) => {
          const error = await rejects(protection(allReader, 1, value), {
            code: '22023',
          });
          assert.ok(!error.message.includes(text), 'message names no id');
          assert.ok(
            !String(error.detail ?? '').includes(text),
            'detail names no id',
          );
        };
        assert.deepEqual(await protection(allReader, 1, []), []);
        const thousand = Array.from({ length: 1000 }, (_, index) => ({
          userId: `s4b1-missing-${suffix}-${index}`,
        }));
        assert.deepEqual(await protection(allReader, 1, thousand), []);
        assert.deepEqual(
          await protection(allReader, 1, [{ userId: 'u'.repeat(128) }]),
          [],
        );
        await expectInput(undefined, '92023');
        await expectInput(null, '92023');
        await expectInput('[]', marker);
        await expectInput(true, '92023');
        await expectInput({}, '92023');
        await expectInput(
          Array.from({ length: 1001 }, (_, index) => ({
            userId: `s4b1-over-${suffix}-${index}`,
          })),
          '92023',
        );
        await expectInput(['string'], '92023');
        await expectInput([true], '92023');
        await expectInput([{}], '92023');
        await expectInput([{ userId: marker, extra: true }], marker);
        await expectInput([{ userId: 5 }], '92023');
        await expectInput([{ userId: '' }], '92023');
        await expectInput([{ userId: 'u'.repeat(129) }], '92023');
        await expectInput([{ userId: marker }, { userId: marker }], marker);
        await expectInput([{ userId: marker, live: null }], marker);
        await expectInput([{ userId: marker, live: [] }], marker);
        const missing = live();
        delete missing.hasAdminRole;
        await expectInput([{ userId: marker, live: missing }], marker);
        await expectInput(
          [{ userId: marker, live: { ...live(), extra: true } }],
          marker,
        );
        await expectInput(
          [{ userId: marker, live: { ...live(), primaryEmail: 7 } }],
          marker,
        );
        await expectInput(
          [{ userId: marker, live: { ...live(), aliases: 'x' } }],
          marker,
        );
        await expectInput(
          [{ userId: marker, live: { ...live(), aliases: [7] } }],
          marker,
        );
        await expectInput(
          [
            {
              userId: marker,
              live: { ...live(), nonEditableAliases: ['x', false] },
            },
          ],
          marker,
        );
        await expectInput(
          [{ userId: marker, live: { ...live(), isAdmin: 'yes' } }],
          marker,
        );
        await expectInput(
          [
            {
              userId: marker,
              live: { ...live(), isDelegatedAdmin: null },
            },
          ],
          marker,
        );
        await expectInput(
          [{ userId: marker, live: { ...live(), hasAdminRole: 1 } }],
          marker,
        );
      },
    );

    await check(
      'connection account: cached email and alias match by lower(); live primaryEmail, aliases, and nonEditableAliases replace the cache',
      async () => {
        const rows = await protection(allReader, 1, [
          { userId: ids.email },
          { userId: ids.alias },
          { userId: ids.retired },
          { userId: ids.other },
          { userId: ids.nonedit },
          { userId: ids.plain },
        ]);
        const byId = new Map(rows.map((row) => [row.user_id, row]));
        assert.equal(byId.get(ids.email).connection_account, true);
        assert.equal(byId.get(ids.alias).connection_account, true);
        assert.equal(byId.get(ids.retired).connection_account, false);
        assert.equal(byId.get(ids.other).connection_account, false);
        assert.equal(byId.get(ids.nonedit).connection_account, false);
        assert.equal(byId.get(ids.plain).connection_account, false);

        const liveConn = {
          primaryEmail: 'other.probe@example.org',
          aliases: [],
          nonEditableAliases: [],
          isAdmin: false,
          isDelegatedAdmin: false,
          hasAdminRole: false,
        };
        assert.equal(
          (await protectionOne(allReader, ids.email, liveConn))
            .connection_account,
          false,
        );
        assert.equal(
          (await protectionOne(allReader, ids.alias, liveConn))
            .connection_account,
          false,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.other, {
              ...liveConn,
              primaryEmail: 'protected.person@example.org',
            })
          ).connection_account,
          true,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.other, {
              ...liveConn,
              aliases: ['protected.person@example.org'],
            })
          ).connection_account,
          true,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.other, {
              ...liveConn,
              primaryEmail: 'xprotected.person@example.org',
            })
          ).connection_account,
          false,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.other, {
              ...liveConn,
              aliases: ['PROTECTED.PERSON@EXAMPLE.ORG.evil'],
            })
          ).connection_account,
          false,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.nonedit, {
              ...liveConn,
              nonEditableAliases: ['Protected.Person@Example.ORG'],
            })
          ).connection_account,
          true,
        );
      },
    );

    await check(
      'google role: cached is_admin gives super, is_delegated_admin gives delegated, both gives super; live flags replace the cache and hasAdminRole gives delegated',
      async () => {
        const rows = await protection(allReader, 1, [
          { userId: ids.admin },
          { userId: ids.delegated },
          { userId: ids.both },
          { userId: ids.plain },
        ]);
        const byId = new Map(rows.map((row) => [row.user_id, row]));
        assert.equal(byId.get(ids.admin).google_role, 'super');
        assert.equal(byId.get(ids.delegated).google_role, 'delegated');
        assert.equal(byId.get(ids.both).google_role, 'super');
        assert.equal(byId.get(ids.plain).google_role, null);

        const live = {
          primaryEmail: 'live@example.org',
          aliases: [],
          nonEditableAliases: [],
          isAdmin: false,
          isDelegatedAdmin: false,
          hasAdminRole: false,
        };
        assert.equal(
          (await protectionOne(allReader, ids.admin, live)).google_role,
          null,
        );
        assert.equal(
          (await protectionOne(allReader, ids.delegated, live)).google_role,
          null,
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.plain, {
              ...live,
              isAdmin: true,
            })
          ).google_role,
          'super',
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.plain, {
              ...live,
              isDelegatedAdmin: true,
            })
          ).google_role,
          'delegated',
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.plain, {
              ...live,
              hasAdminRole: true,
            })
          ).google_role,
          'delegated',
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.admin, {
              ...live,
              isAdmin: true,
              isDelegatedAdmin: true,
            })
          ).google_role,
          'super',
        );
        assert.equal(
          (
            await protectionOne(allReader, ids.admin, {
              ...live,
              isDelegatedAdmin: true,
            })
          ).google_role,
          'delegated',
        );
      },
    );

    await check(
      'campus commander account: an enabled accounts.google.com principal with the user ID as subject protects; disabled and another issuer do not',
      async () => {
        const rows = await protection(allReader, 1, [
          { userId: ids['cm-enabled'] },
          { userId: ids['cm-disabled'] },
          { userId: ids['cm-other'] },
        ]);
        const byId = new Map(rows.map((row) => [row.user_id, row]));
        assert.equal(
          byId.get(ids['cm-enabled']).campus_commander_account,
          true,
        );
        assert.equal(
          byId.get(ids['cm-disabled']).campus_commander_account,
          false,
        );
        assert.equal(byId.get(ids['cm-other']).campus_commander_account, false);
        assert.equal(
          (
            await protectionOne(allReader, ids['cm-enabled'], {
              primaryEmail: 'live@example.org',
              aliases: [],
              nonEditableAliases: [],
              isAdmin: false,
              isDelegatedAdmin: false,
              hasAdminRole: false,
            })
          ).campus_commander_account,
          true,
        );
      },
    );

    await check(
      'pending invitation: a person who waits for the confirmation and a person whom an open invitation names are protected; an ended invitation, one that names nobody, and another issuer protect nobody',
      async () => {
        // No user here has a principal. Each one has one invitation, and `true` protects.
        const [names, waits] = [{ names: true }, { waits: true }];
        const invitations = [
          ['pending', true, waits],
          // The person of an open invitation can use its link and sign in.
          ['issued', true, names],
          ['redeeming', true, names],
          // The database does not know the person of an invitation without an expected subject.
          ['issued', false, {}],
          ['redeeming', false, {}],
          ['issued', false, { ...names, from: otherIssuer }],
          ['redeeming', false, { ...names, from: otherIssuer }],
          ['pending', false, { ...waits, from: otherIssuer }],
          // No later call marked these as expired. The time refuses each later step of them.
          ['issued', false, { ...names, left: '-1 second' }],
          ['redeeming', false, { ...names, left: '-1 second' }],
          ['pending', false, { ...waits, left: '-1 second' }],
          ['revoked', false, names],
          ['revoked', false, waits],
          ['expired', false, names],
          ['expired', false, waits],
          ['accepted', false, { ...names, ...waits }],
        ].map((row, index) => [`s4b1-${suffix}-invited-${index}`, ...row]);
        await migrator.query('BEGIN');
        try {
          for (const [userId, status, , more] of invitations) {
            const { from = accountsSubject, left = '1 hour' } = more;
            await admin(
              `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
                 two_step_enrolled,aliases,last_entity_sync)
               SELECT customer_id,$2,$2||'@example.org',org_unit_path,false,false,true,'[]',clock_timestamp()
                 FROM cc.users WHERE user_id=$1`,
              [ids.plain, userId],
            );
            await admin(
              `INSERT INTO cc.application_invitations(id,created_by,issuer,label,intended_grants,status,
                 token_hash,expected_subject,candidate_subject,candidate_name,created_at,expires_at)
               VALUES(gen_random_uuid(),$1,$2,'S4B1','[]',$3,md5($4)||md5($4),
                 CASE WHEN $5 THEN $4 END,CASE WHEN $6 THEN $4 END,CASE WHEN $6 THEN 'S4B1' END,
                 now()-interval '1 day',now()+$7::interval)`,
              [
                ...[allReader, from, status, userId],
                ...[more.names === true, more.waits === true, left],
              ],
            );
          }
          const live = {
            primaryEmail: 'live@example.org',
            aliases: [],
            nonEditableAliases: [],
            isAdmin: false,
            isDelegatedAdmin: false,
            hasAdminRole: false,
          };
          for (const more of [{}, { live }]) {
            const rows = await protection(
              allReader,
              1,
              invitations.map(([userId]) => ({ userId, ...more })),
              migrator,
            );
            assert.deepEqual(
              rows
                .map((row) => [row.user_id, row.campus_commander_account])
                .sort(),
              invitations
                .map(([userId, , protects]) => [userId, protects])
                .sort(),
            );
          }
        } finally {
          await migrator.query('ROLLBACK');
        }
      },
    );

    await check(
      'scope rows: all sees every user including removed and outside in user_id order; scoped sees inside non-removed only with and without live; removed, outside, and unknown give equal empty rows; live keeps the cached path',
      async () => {
        const unknown = `s4b1-unknown-${suffix}`;
        const allRows = await protection(allReader, 1, [
          ...Object.values(ids).map((userId) => ({ userId })),
          { userId: unknown },
        ]);
        const expectedAll = [...Object.values(ids)].sort();
        assert.deepEqual(
          allRows.map((row) => row.user_id),
          expectedAll,
        );
        const live = {
          primaryEmail: 'live@example.org',
          aliases: [],
          nonEditableAliases: [],
          isAdmin: false,
          isDelegatedAdmin: false,
          hasAdminRole: false,
        };
        for (const withLive of [false, true]) {
          const item = (userId) => (withLive ? { userId, live } : { userId });
          const scopedRows = await protection(scopedReader, 1, [
            ...Object.values(ids).map((userId) => item(userId)),
            item(unknown),
          ]);
          const expectedScoped = [
            ids.email,
            ids.alias,
            ids.retired,
            ids.other,
            ids.nonedit,
            ids.admin,
            ids.delegated,
            ids.both,
            ids.plain,
            ids['cm-enabled'],
            ids['cm-disabled'],
            ids['cm-other'],
          ].sort();
          assert.deepEqual(
            scopedRows.map((row) => row.user_id),
            expectedScoped,
          );
          const insideAnswer = await protection(scopedReader, 1, [
            item(ids.email),
          ]);
          const outsideAnswer = await protection(scopedReader, 1, [
            item(ids.outside),
          ]);
          const removedAnswer = await protection(scopedReader, 1, [
            item(ids.removed),
          ]);
          const unknownAnswer = await protection(scopedReader, 1, [
            item(unknown),
          ]);
          assert.deepEqual(
            insideAnswer.map((row) => row.user_id),
            [ids.email],
          );
          assert.deepEqual(outsideAnswer, []);
          assert.deepEqual(removedAnswer, outsideAnswer);
          assert.deepEqual(unknownAnswer, outsideAnswer);
          assert.ok(await protectionOne(allReader, ids.removed, live));
          assert.deepEqual(
            (await protectionOne(allReader, ids.outside, live)).user_id,
            ids.outside,
          );
        }
      },
    );

    await check(
      'connection rules: a retired credential subject never decides, and an inactive connection keeps its current credential and the connection account',
      async () => {
        assert.equal(
          (
            await adminRow(
              'SELECT delegated_subject FROM cc.google_credentials WHERE id=$1',
              [retiredCredential],
            )
          ).delegated_subject,
          retiredSubject,
        );
        await admin(
          'UPDATE cc.google_connection SET active=false WHERE singleton',
        );
        try {
          const inactive = await protection(allReader, 1, [
            { userId: ids.email },
            { userId: ids.retired },
          ]);
          const byId = new Map(inactive.map((row) => [row.user_id, row]));
          assert.equal(byId.get(ids.email).connection_account, true);
          assert.equal(byId.get(ids.retired).connection_account, false);
        } finally {
          await admin(
            'UPDATE cc.google_connection SET active=true WHERE singleton',
          );
        }
      },
    );

    await check(
      'privileges and body: runtime alone executes; STABLE SECURITY DEFINER with search path; no write and no lock; the rule comments exist',
      async () => {
        const functions = await admin(
          `SELECT p.oid::regprocedure::text AS signature,p.provolatile,p.prosecdef,
             p.proconfig,p.proacl::text[] AS acl,p.prosrc,
             pg_get_function_arguments(p.oid) AS args,
             pg_get_function_result(p.oid) AS result,
             has_function_privilege('cc-app',p.oid,'EXECUTE') AS runtime_exec,
             has_function_privilege('public',p.oid,'EXECUTE') AS public_exec,
             has_function_privilege('cc-kestra',p.oid,'EXECUTE') AS kestra_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='cc' AND p.proname='user_protection'
           ORDER BY p.oid::regprocedure::text`,
        );
        assert.equal(functions.length, 1);
        const row = functions[0];
        assert.equal(row.signature, 'cc.user_protection(uuid,integer,jsonb)');
        assert.equal(
          row.args,
          'p_actor uuid, p_version integer, p_users jsonb',
        );
        assert.equal(
          row.result,
          'TABLE(user_id text, connection_account boolean, google_role text, campus_commander_account boolean)',
        );
        assert.equal(row.provolatile, 's');
        assert.equal(row.prosecdef, true);
        assert.ok(
          row.proconfig.some((item) =>
            /^search_path=pg_catalog, ?cc$/.test(item),
          ),
        );
        assert.equal(row.runtime_exec, true);
        assert.equal(row.public_exec, false);
        assert.equal(row.kestra_exec, false);
        const grantees = (row.acl ?? [])
          .map((item) => item.split('=')[0].replace(/^"|"$/g, ''))
          .filter((name) => name !== 'cc-migrator');
        assert.deepEqual(grantees, ['cc-app']);
        const body = stripComments(row.prosrc);
        assert.ok(
          /^\s*DECLARE[\s\S]*?BEGIN\s+connection\s*:=\s*cc\.entity_job_reader\(p_actor,p_version,'user'\);/.test(
            body,
          ),
          'the gate is the first statement',
        );
        assert.equal(
          /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|PERFORM|nextval|setval)\b/i.test(
            body,
          ),
          false,
          'the body writes nothing',
        );
        assert.equal(
          /\bFOR\s+(UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(body),
          false,
          'the body takes no row lock',
        );
        assert.equal(
          /pg_advisory/i.test(body),
          false,
          'the body takes no advisory lock',
        );
        const migration = readFileSync(
          new URL('./migrations/087-user-protection.sql', import.meta.url),
          'utf8',
        );
        assert.ok(
          migration.includes(
            'A missing row is a\n-- refusal, never "not protected"',
          ),
          'caller refusal rule comment',
        );
        assert.ok(
          migration.includes('No sync reads nonEditableAliases'),
          'nonEditableAliases limit comment',
        );
      },
    );

    await check(
      'outside role: a login role with schema usage and no function grant takes 42501 for cc.user_protection',
      async () => {
        const roleName = `cc-s4b1-outsider-${suffix}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE ${quote(roleName)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO ${quote(roleName)}`,
          );
          await adminSession.query(
            `GRANT USAGE ON SCHEMA cc TO ${quote(roleName)}`,
          );
          outsider = await connect(roleName, 'cc-app');
          const denied = await rejects(
            outsider.query(
              'SELECT * FROM cc.user_protection($1,$2,$3::jsonb)',
              [allReader, 1, '[]'],
            ),
            { code: '42501' },
          );
          assert.match(
            denied.message,
            /permission denied for function user_protection/,
          );
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM ${quote(roleName)}`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM ${quote(roleName)}`,
            );
            await adminSession.query(`DROP ROLE ${quote(roleName)}`);
          }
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
  } finally {
    await admin(
      `UPDATE cc.google_connection
       SET credential_id=$1,generation=$2,active=$3,encryption_key_id=$4
       WHERE singleton`,
      [
        savedConnection.credential_id,
        savedConnection.generation,
        savedConnection.active,
        savedConnection.encryption_key_id,
      ],
    ).catch(() => undefined);
    if (credentials.length)
      await admin(
        'DELETE FROM cc.google_credentials WHERE id=ANY($1::uuid[])',
        [credentials],
      );
    await clearAccessRows(migrator, {
      principals,
      roles,
      collections,
      assignments,
    });
    if (principals.length)
      await admin(
        'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
        [principals],
      );
    if (users.length)
      await admin(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
        [customer, users],
      );
    if (orgUnits.length)
      await admin(
        'DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[])',
        [customer, orgUnits],
      );
    if (principals.length)
      await admin(
        'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
        [principals],
      );
  }

  return results;
}
