import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';
import { cleanRecord, summarize } from '../../api-e2e/entity-kit-timing.mjs';

/**
 * The write timing of S1 design section 5: the recompute of one root collection, the hierarchy
 * publish of one renamed unit, and the role save that recomputes 50 assignees. The three writes
 * stay outside the read gate, so the suite records their p95 values and gates nothing.
 *
 * The counts follow the design: 10 warm-ups and 200 samples of each operation with
 * `CC_ACCESS_TIMING=1`, and 1 warm-up and 3 samples without it, so the integration target runs
 * each path once. The record is written only with the variable set.
 *
 * The fixture runs through the S1 save functions of `access-saves.integration.mjs`. It snapshots
 * every shared row that the fixture can change, restores each one, and asserts the restore in a
 * read-back after success and after an injected failure. The timing span holds only the statement
 * or the service call: the payloads and the service arguments are prepared before the clock.
 */
const DEFAULTS = { warmups: 1, samples: 3 };
const FULL_RUN = { warmups: 10, samples: 200 };
const counts = () =>
  process.env.CC_ACCESS_TIMING === '1' ? FULL_RUN : DEFAULTS;

/** The decorator transform of `access-routes.integration.mjs`: the service module carries Nest decorators. */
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
  return { AccessService: service.AccessService };
};

/** The six held actions of the root role: five device actions and one user read. */
const ROOT_ACTIONS = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'users:read',
];
/** The two held actions of the role that 50 persons carry. */
const SCHOOL_ACTIONS = ['devices:read', 'users:read'];
/** The action that alternates on and off the 50-person role. */
const TOGGLED_ACTION = 'devices:status';
const ROLE_NAME = 'Timing school role';
const ROOT_ROLE_NAME = 'Timing root role';
const ROOT_COLLECTION_NAME = 'Timing root scope';
/** The renamed leaf, and the two paths that its samples alternate. */
const RENAMED_LEAF = 'timing-leaf-001-1-1';
const RENAMED_PATHS = [
  '/Schools/School 1/Group 1/Leaf renamed A',
  '/Schools/School 1/Group 1/Leaf renamed B',
];
/** The path of the fixture tree. Every sample moves the leaf off it, so every sample changes. */
const FIXTURE_LEAF_PATH = '/Schools/School 1/Group 1/Leaf 1';
const UNIT_COUNT = 10000;
const PERSON_COUNT = 50;
const ROOT_PATH_ROWS = UNIT_COUNT * ROOT_ACTIONS.length;

/**
 * The 10,000 units of one publish: the root, `/Schools`, 99 schools with 3 groups of 32 leaves,
 * and 98 district units. One leaf carries the path that the publish samples alternate.
 */
function unitTree(leafPath) {
  const units = [
    {
      orgUnitId: 'timing-root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
    },
    {
      orgUnitId: 'timing-schools',
      name: 'Schools',
      orgUnitPath: '/Schools',
      parentOrgUnitId: 'timing-root',
    },
  ];
  for (let school = 1; school <= 99; school += 1) {
    const schoolId = `timing-school-${school}`;
    units.push({
      orgUnitId: schoolId,
      name: `School ${school}`,
      orgUnitPath: `/Schools/School ${school}`,
      parentOrgUnitId: 'timing-schools',
    });
    for (let group = 1; group <= 3; group += 1) {
      const groupId = `${schoolId}-group-${group}`;
      units.push({
        orgUnitId: groupId,
        name: `Group ${group}`,
        orgUnitPath: `/Schools/School ${school}/Group ${group}`,
        parentOrgUnitId: schoolId,
      });
      for (let leaf = 1; leaf <= 32; leaf += 1) {
        const renamed = school === 1 && group === 1 && leaf === 1;
        units.push({
          orgUnitId: `timing-leaf-${String(school).padStart(3, '0')}-${group}-${leaf}`,
          name: `Leaf ${leaf}`,
          orgUnitPath: renamed
            ? leafPath
            : `/Schools/School ${school}/Group ${group}/Leaf ${leaf}`,
          parentOrgUnitId: groupId,
        });
      }
    }
  }
  for (let district = 1; district <= 98; district += 1)
    units.push({
      orgUnitId: `timing-district-${district}`,
      name: `District ${district}`,
      orgUnitPath: `/District ${district}`,
      parentOrgUnitId: 'timing-root',
    });
  assert.equal(units.length, UNIT_COUNT);
  return units;
}

// The publish samples send these payloads. The construction and the serialization happen once,
// outside every timed span, so a sample measures only the publish statement (S1 design section 5).
const FIXTURE_TREE = JSON.stringify(unitTree(FIXTURE_LEAF_PATH));
const RENAME_TREES = RENAMED_PATHS.map((path) =>
  JSON.stringify(unitTree(path)),
);

export async function qualifyAccessTiming({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  void connect;
  void close;
  void password;
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
  const timing = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const correlations = [];
  const sql = (text, values = []) => migrator.query(text, values);
  /**
   * Every shared row that a publish or a save of the fixture can change: the tree, the hierarchy,
   * the entry paths, the scope and the counters of every custom-role holder, both sync-state rows,
   * and the active mark of the connection. The instance keeps timestamps as text, because the
   * `pg` driver drops the microseconds of a `timestamptz` when it parses it into a Date.
   */
  const shared = async () => {
    const holders = (
      await sql(
        `SELECT DISTINCT a.principal_id
           FROM cc.access_assignments a
           JOIN cc.access_roles r ON r.role_id=a.role_id
          WHERE r.builtin IS NULL
          ORDER BY a.principal_id`,
      )
    ).rows.map((row) => row.principal_id);
    return {
      units: (
        await sql(
          `SELECT customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,
                  observed_at::text AS observed_at
             FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_id`,
          [customer],
        )
      ).rows,
      hierarchy:
        (
          await sql(
            `SELECT customer_id,revision,refreshed_at::text AS refreshed_at,unit_count,
                    failure,failed_at::text AS failed_at
               FROM cc.org_unit_hierarchy WHERE customer_id=$1`,
            [customer],
          )
        ).rows[0] ?? null,
      entries: (
        await sql(
          `SELECT e.collection_id,e.org_unit_id,e.include_descendants,e.last_known_path
             FROM cc.org_unit_collection_entries e
             JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id
            WHERE c.customer_id=$1
            ORDER BY e.collection_id,e.org_unit_id`,
          [customer],
        )
      ).rows,
      holders,
      scopePaths: holders.length
        ? (
            await sql(
              `SELECT principal_id,action,org_unit_path,assignment_id
                 FROM cc.access_scope_paths
                WHERE principal_id=ANY($1::uuid[])
                ORDER BY principal_id,action,org_unit_path,assignment_id`,
              [holders],
            )
          ).rows
        : [],
      principals: holders.length
        ? (
            await sql(
              `SELECT id,permission_version,scope_revision
                 FROM cc.application_principals
                WHERE id=ANY($1::uuid[]) ORDER BY id`,
              [holders],
            )
          ).rows
        : [],
      deviceCache:
        (
          await sql(
            `SELECT customer_id,generation,observed_at::text AS observed_at,device_count,
                    telemetry_failure,telemetry_failure_requested_by,telemetry_version,
                    failure,failure_requested_by,checked_at::text AS checked_at,correlation_id
               FROM cc.device_sync_state WHERE customer_id=$1`,
            [customer],
          )
        ).rows[0] ?? null,
      userCache:
        (
          await sql(
            `SELECT customer_id,generation,observed_at::text AS observed_at,user_count,
                    failure,failure_requested_by,checked_at::text AS checked_at,correlation_id
               FROM cc.user_sync_state WHERE customer_id=$1`,
            [customer],
          )
        ).rows[0] ?? null,
    };
  };
  const saved = await shared();
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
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
  const count = async (table, where = '', values = []) =>
    (
      await sql(
        `SELECT count(*)::int AS count FROM cc.${table} ${where}`,
        values,
      )
    ).rows[0].count;
  const principal = async (label) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,true)',
      [id, issuer, `s1v1-${label}-${randomUUID()}`, `S1V1 ${label}`],
    );
    principals.push(id);
    return id;
  };
  const platformAdmin = async (label) => {
    const id = await principal(label);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions)
      await sql(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify({ kind: 'platform' })],
      );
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
  const collectionOf = async (name, entries) => {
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
  const publish = async (payload, requester) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      generation,
      payload,
      requester,
    ]);
  const revision = async () =>
    (
      await sql(
        'SELECT revision FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      )
    ).rows[0]?.revision;
  const leafPath = async () =>
    (
      await sql(
        'SELECT org_unit_path FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, RENAMED_LEAF],
      )
    ).rows[0]?.org_unit_path;
  const pathRows = (principalId, action) =>
    count('access_scope_paths', 'WHERE principal_id=$1 AND action=$2', [
      principalId,
      action,
    ]);
  const versions = async (ids) =>
    (
      await sql(
        'SELECT id,permission_version,scope_revision FROM cc.application_principals WHERE id=ANY($1::uuid[]) ORDER BY id',
        [ids],
      )
    ).rows;
  const correlation = () => {
    const id = randomUUID();
    correlations.push(id);
    return id;
  };

  /**
   * One operation: `prepare` before the clock, `sample` inside it, and `after` outside it. A
   * sample measures only its statement or service call (S1 design section 5). `record` false
   * keeps a control operation out of the JSON record.
   */
  const run = async (
    operation,
    countsOf,
    sample,
    after,
    { prepare, record = true } = {},
  ) => {
    const { warmups, samples } = counts();
    const taken = [];
    for (let index = 0; index < warmups + samples; index += 1) {
      if (prepare) await prepare(index);
      const started = process.hrtime.bigint();
      await sample(index);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (index >= warmups) taken.push(elapsed);
      if (after) await after(index);
    }
    assert.equal(taken.length, samples);
    const summary = summarize(taken);
    const line =
      `${operation}: ${countsOf}, samples ${taken.length}, warmups ${warmups}, ` +
      `p50 ${summary.medianMs} ms, p95 ${summary.p95Ms} ms`;
    results.push(line);
    process.stderr.write(`${line}\n`);
    const row = {
      operation,
      samples: taken.length,
      warmups,
      ...summary,
    };
    if (record) timing.push(row);
    return row;
  };

  const { AccessService } = await load();
  const service = new AccessService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: (text, values = []) => runtime.query(text, values),
      },
    },
  );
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

  await migrator.query('UPDATE cc.google_connection SET active=true');
  const administrator = await platformAdmin('administrator');
  const person0 = await principal('root holder');
  const persons = [];
  for (let index = 1; index <= PERSON_COUNT; index += 1)
    persons.push(await principal(`school ${index}`));

  let suiteError = null;
  try {
    // One publish builds the whole tree, outside every timed span.
    await publish(FIXTURE_TREE, administrator);
    const rootRole = await roleOf(ROOT_ROLE_NAME, ROOT_ACTIONS);
    const schoolRole = await roleOf(ROLE_NAME, SCHOOL_ACTIONS);
    const rootCollection = await collectionOf(ROOT_COLLECTION_NAME, [
      ['timing-root', true],
    ]);
    await assignmentOf(person0, rootRole, rootCollection);
    for (let index = 0; index < PERSON_COUNT; index += 1) {
      const school = await collectionOf(`Timing school scope ${index + 1}`, [
        [`timing-school-${index + 1}`, true],
      ]);
      await assignmentOf(persons[index], schoolRole, school);
    }
    // The fixture recomputes the scope once, before the first timed sample.
    await sql('SELECT cc.recompute_access_scope($1::uuid[])', [
      [person0, ...persons],
    ]);

    await check(
      'P1 the recompute of one root collection writes 60,000 rows',
      async () => {
        await run(
          'recompute-root',
          `units ${UNIT_COUNT}, actions ${ROOT_ACTIONS.length}, persons 1`,
          () =>
            sql('SELECT cc.recompute_access_scope($1::uuid[])', [[person0]]),
          async () => {
            const rows = await pathRows(person0, 'devices:read');
            assert.equal(rows, UNIT_COUNT, 'The root scope holds its units.');
            const every = await count(
              'access_scope_paths',
              'WHERE principal_id=$1',
              [person0],
            );
            assert.equal(every, ROOT_PATH_ROWS, 'P0 holds 60,000 path rows.');
          },
        );
      },
    );

    await check(
      'P2 the publish of one renamed unit steps the revision by one',
      async () => {
        let before = await revision();
        await run(
          'publish-rename',
          `units ${UNIT_COUNT}, renamed 1`,
          async (index) => {
            await publish(
              RENAME_TREES[index % RENAME_TREES.length],
              administrator,
            );
          },
          async (index) => {
            const after = await revision();
            assert.equal(
              after,
              before + 1,
              `The sample stepped the revision from ${before} to ${after}.`,
            );
            assert.equal(
              await leafPath(),
              RENAMED_PATHS[index % RENAMED_PATHS.length],
              'The renamed path is stored.',
            );
            before = after;
          },
        );
      },
    );

    await check('P3 the role save reaches all 50 assignees', async () => {
      const session = await sessionOf(administrator);
      let expectedRevision = (
        await sql('SELECT revision FROM cc.access_roles WHERE role_id=$1', [
          schoolRole,
        ])
      ).rows[0].revision;
      let before = await versions(persons);
      // The alternating permissions and the correlation identifiers are prepared before the
      // clock starts, so a sample measures only the service call (S1 design section 5).
      const prepared = Array.from(
        { length: counts().warmups + counts().samples },
        (_, index) => ({
          permissions:
            index % 2 === 0
              ? [...SCHOOL_ACTIONS, TOGGLED_ACTION]
              : [...SCHOOL_ACTIONS],
          correlation: correlation(),
        }),
      );
      let savedRole = null;
      await run(
        'role-save',
        `persons ${PERSON_COUNT}, actions ${SCHOOL_ACTIONS.length + 1}`,
        async (index) => {
          const item = prepared[index];
          savedRole = await service.saveRole(
            session,
            schoolRole,
            {
              expectedRevision,
              name: ROLE_NAME,
              permissions: item.permissions,
            },
            item.correlation,
          );
        },
        async (index) => {
          const { permissions } = prepared[index];
          assert.deepEqual(
            [...savedRole.role.permissions].sort(),
            [...permissions].sort(),
            'The service answers the saved role.',
          );
          assert.equal(
            savedRole.affectedPrincipals,
            PERSON_COUNT,
            'The save reaches every assignee.',
          );
          expectedRevision = savedRole.role.revision;
          const after = await versions(persons);
          for (let person = 0; person < persons.length; person += 1)
            for (const field of ['permission_version', 'scope_revision'])
              assert.equal(
                after[person][field],
                before[person][field] + 1,
                `A person of the 50 stepped ${field} by one.`,
              );
          before = after;
        },
      );
    });

    await check(
      'P4 the counts switch decides the samples and the record',
      async () => {
        // Preconditions: the switch of this run, and the rows that the three operations wrote.
        const full = process.env.CC_ACCESS_TIMING === '1';
        const expected = full ? FULL_RUN : DEFAULTS;
        assert.deepEqual(
          counts(),
          expected,
          `The counts switch answers ${JSON.stringify(counts())}.`,
        );
        assert.deepEqual(
          timing.map((row) => row.operation),
          ['recompute-root', 'publish-rename', 'role-save'],
          'The suite times the three writes of section 5.',
        );
        for (const row of timing) {
          assert.equal(
            row.warmups,
            expected.warmups,
            `${row.operation} warm-ups.`,
          );
          assert.equal(
            row.samples,
            expected.samples,
            `${row.operation} samples.`,
          );
        }
        if (!full)
          assert.equal(
            existsSync(
              join(
                process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? 'dist/client-review',
                'access-write-timing.json',
              ),
            ),
            false,
            'The suite writes no record without the switch.',
          );
      },
    );

    await check('P5 the write clock excludes prepared work', async () => {
      // Preconditions: a 20 ms preparation before each sample and an empty timed sample.
      const row = await run(
        'preparation-control',
        'prepared delay 20 ms',
        async () => undefined,
        null,
        {
          prepare: () => new Promise((resolve) => setTimeout(resolve, 20)),
          record: false,
        },
      );
      assert.equal(row.samples, counts().samples);
      assert.ok(
        row.p95Ms < 10,
        `The recorded p95 is ${row.p95Ms} ms, so preparation fell inside the clock.`,
      );
    });

    await check(
      'the fixture leaves the root scope and the 50 assignees',
      async () => {
        assert.equal(
          await count('access_scope_paths', 'WHERE principal_id=$1', [person0]),
          ROOT_PATH_ROWS,
        );
        const held = await versions(persons);
        assert.equal(held.length, PERSON_COUNT);
        assert.equal(
          await count('access_assignments', 'WHERE role_id=$1', [schoolRole]),
          PERSON_COUNT,
        );
      },
    );

    if (process.env.CC_ACCESS_TIMING === '1') {
      const version = (await sql('SELECT version() AS version')).rows[0]
        .version;
      const record = cleanRecord(
        {
          commit: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          date: new Date().toISOString(),
          nodeVersion: process.version,
          cpuModel: os.cpus()[0].model,
          cpuCount: os.cpus().length,
          postgresVersion: version.split(',')[0],
          units: UNIT_COUNT,
          persons: PERSON_COUNT + 1,
          actions: ROOT_ACTIONS.length,
          operations: timing,
        },
        customer,
      );
      const folder =
        process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? 'dist/client-review';
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, 'access-write-timing.json'),
        `${JSON.stringify(record, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
  } catch (error) {
    suiteError = error;
  } finally {
    try {
      // The rows that the fixture added go first, in foreign-key order.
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
        'DELETE FROM cc.access_definition_changes WHERE actor_id=ANY($1::uuid[])',
        [principals],
      );
      await sql(
        'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[]) OR correlation_id=ANY($2::uuid[])',
        [principals, correlations],
      );
      await sql(
        'DELETE FROM cc.application_access_changes WHERE actor_id=ANY($1::uuid[])',
        [principals],
      );
      // The publish above marks both cache rows with the requester. Remove the rows before the
      // fixture persons go, then restore the kept cache and failure columns after they are gone.
      await sql('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await sql(
        'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
        [principals],
      );
      if (saved.deviceCache) {
        const state = saved.deviceCache;
        await sql(
          `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count,
             telemetry_failure,telemetry_failure_requested_by,telemetry_version,failure,
             failure_requested_by,checked_at,correlation_id)
           VALUES($1,$2,$3::timestamptz,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11)`,
          [
            state.customer_id,
            state.generation,
            state.observed_at,
            state.device_count,
            state.telemetry_failure,
            state.telemetry_failure_requested_by,
            state.telemetry_version,
            state.failure,
            state.failure_requested_by,
            state.checked_at,
            state.correlation_id,
          ],
        );
      }
      if (saved.userCache) {
        const state = saved.userCache;
        await sql(
          `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count,
             failure,failure_requested_by,checked_at,correlation_id)
           VALUES($1,$2,$3::timestamptz,$4,$5,$6,$7::timestamptz,$8)`,
          [
            state.customer_id,
            state.generation,
            state.observed_at,
            state.user_count,
            state.failure,
            state.failure_requested_by,
            state.checked_at,
            state.correlation_id,
          ],
        );
      }
      // The tree and its hierarchy, with the timestamps that the snapshot read as text.
      await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
      for (const item of saved.units)
        await sql(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
            VALUES($1,$2,$3,$4,$5,$6::timestamptz)`,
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
            VALUES($1,$2,$3::timestamptz,$4,$5,$6::timestamptz)`,
          [
            saved.hierarchy.customer_id,
            saved.hierarchy.revision,
            saved.hierarchy.refreshed_at,
            saved.hierarchy.unit_count,
            saved.hierarchy.failure,
            saved.hierarchy.failed_at,
          ],
        );
      // The entry paths that the publish refreshed for the earlier collections.
      for (const item of saved.entries)
        await sql(
          'UPDATE cc.org_unit_collection_entries SET include_descendants=$3,last_known_path=$4 WHERE collection_id=$1 AND org_unit_id=$2',
          [
            item.collection_id,
            item.org_unit_id,
            item.include_descendants,
            item.last_known_path,
          ],
        );
      // The scope and the counters of every holder outside the fixture. A publish recomputes
      // every custom-role holder, so a restore of the tree alone leaves their scope empty.
      if (saved.holders.length) {
        await sql(
          'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
          [saved.holders],
        );
        for (const item of saved.scopePaths)
          await sql(
            'INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,$2,$3,$4)',
            [
              item.principal_id,
              item.action,
              item.org_unit_path,
              item.assignment_id,
            ],
          );
        for (const item of saved.principals)
          await sql(
            'UPDATE cc.application_principals SET permission_version=$2,scope_revision=$3 WHERE id=$1',
            [item.id, item.permission_version, item.scope_revision],
          );
      }
      await sql('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
        connection.active,
      ]);
      // A successful run leaves no row of this suite behind.
      const remaining = {
        units: await count('org_units', 'WHERE org_unit_id LIKE $1', [
          'timing-%',
        ]),
        principals: await count(
          'application_principals',
          'WHERE id=ANY($1::uuid[])',
          [principals],
        ),
        roles: await count('access_roles', 'WHERE role_id=ANY($1::uuid[])', [
          roles,
        ]),
        collections: await count(
          'org_unit_collections',
          'WHERE collection_id=ANY($1::uuid[])',
          [collections],
        ),
        assignments: await count(
          'access_assignments',
          'WHERE assignment_id=ANY($1::uuid[])',
          [assignments],
        ),
        changes: await count(
          'access_definition_changes',
          'WHERE actor_id=ANY($1::uuid[])',
          [principals],
        ),
        events: await count(
          'security_events',
          'WHERE actor_id=ANY($1::uuid[]) OR correlation_id=ANY($2::uuid[])',
          [principals, correlations],
        ),
        accessChanges: await count(
          'application_access_changes',
          'WHERE actor_id=ANY($1::uuid[])',
          [principals],
        ),
      };
      for (const [name, rows] of Object.entries(remaining))
        if (rows) failures.push(`cleanup: ${rows} ${name} remain`);
    } catch (error) {
      failures.push(`cleanup: ${error.message}`);
    }
  }

  // The read-back of the shared rows runs after success and after an injected failure alike.
  await check('P6 the fixture restores the shared state', async () => {
    assert.deepEqual(
      await shared(),
      saved,
      'The shared rows match the snapshot of the suite start.',
    );
  });

  if (suiteError) failures.push(`suite: ${suiteError.message}`);
  if (failures.length)
    throw new Error(`access timing: ${failures.join(' | ')}`);
  return results;
}
