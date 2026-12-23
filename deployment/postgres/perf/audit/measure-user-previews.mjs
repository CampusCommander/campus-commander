// Measure the user value preview reads and the category plan base of
// docs/research/ou-scoped-access-s2-s3-technical-design.md section 3.16 on the S3-B1 audit seed
// (30,000 selected users). The seed holds no category, so this script adds one with a value on
// every user before it times the reads.
//
// Connection: AUDIT_PERF_APP_URL (the application role, for example
// postgresql://cc-app@127.0.0.1:5432/cc-app) and AUDIT_PERF_MIGRATOR_URL (the migration role,
// used once for the category fixture and the scoped schema-manage grant) with PGPASSWORD in the
// environment. The seed of deployment/postgres/perf/audit/seed.sql must be loaded into a fresh
// database first. Optional: --out <path> writes the JSON result.
//
// Run with the contracts test register and the API type transform, so the SQL builders and the
// API classes of the workspace resolve under Node, from the repository root:
//   node --import ./libs/application-contracts/test-register.mjs \
//     --import ./deployment/postgres/api-types.mjs \
//     deployment/postgres/perf/audit/measure-user-previews.mjs --out user-preview-results.json
//
// Each read runs 3 warm-up calls, then 20 measured calls. p50 is the median of the 20 samples,
// p95 is the nearest-rank 19th sample, and max is the largest sample. Each read passes when p95
// is under 1,000 ms. The selection preview times `selectionTargetsSql`. The edit preview times
// `UsersService.previewUsersByIds` and `UsersService.previewEditValues` for 500 users. The
// targets page times `UsersService.readValuePreviewTargets` for a frozen 500-target preview in
// one 100-target page. The category plan base times `cc.read_category_plan_base`. The base case
// times the whole-domain selection statement of the commit before S2-B7.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  selectionTargetsSql,
  userDescriptor,
} from '../../../../api/src/app/users/user-query.ts';
import {
  adder,
  selectionRowsClause,
} from '../../../../api/src/app/entity-kit/entity-sql.ts';
import { UsersService } from '../../../../api/src/app/users/users.service.ts';
import { UserPreviewFiles } from '../../../../api/src/app/users/user-preview-files.ts';
import {
  checkedChanges,
  previewDigest,
  selectionPreviewTargets,
} from '../../../../api/src/app/users/user-attribute-previews.ts';

const connectionString = process.env.AUDIT_PERF_APP_URL;
const migratorString = process.env.AUDIT_PERF_MIGRATOR_URL;
assert.ok(
  connectionString,
  'Set AUDIT_PERF_APP_URL to the application role connection.',
);
assert.ok(
  migratorString,
  'Set AUDIT_PERF_MIGRATOR_URL to the migration role connection.',
);
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const WARMUPS = 3;
const SAMPLES = 20;
const P95_TARGET_MS = 1000;
const PAGE_SIZE = 100;
const CUSTOMER_ID = 'C0auditperf01';
const USER_COUNT = 30_000;
const EDIT_COUNT = 500;
const SCHEMA_ID = 'schema=PerfCat';
const SCHEMA_NAME = 'PerfCat';
const FIELD_NAME = 'Field';

const perfUuid = (label) => {
  const hash = createHash('md5').update(label).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};
const round = (value) => Number(value.toFixed(1));
const percentile = (sorted, fraction) =>
  sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];

const client = new pg.Client({
  connectionString,
  application_name: 'user-preview-perf',
});
const migrator = new pg.Client({
  connectionString: migratorString,
  application_name: 'user-preview-perf-setup',
});
await client.connect();
await migrator.connect();
const artifactDirectory = await mkdtemp(
  join(tmpdir(), 'cc-user-preview-perf-'),
);
const previewFiles = new UserPreviewFiles(artifactDirectory);

const results = [];
const failures = [];
const measure = async (name, person, rowsOf, body) => {
  for (let index = 0; index < WARMUPS; index += 1) await body();
  const samples = [];
  let last = null;
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now();
    last = await body();
    samples.push(performance.now() - started);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const p95 = percentile(sorted, 0.95);
  const passed = p95 < P95_TARGET_MS;
  if (!passed) failures.push(`${person} ${name}: p95 ${round(p95)} ms`);
  const result = {
    case: name,
    person,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(p95),
    maxMs: round(sorted.at(-1)),
    targetMs: P95_TARGET_MS,
    passed,
    rows: rowsOf(last),
  };
  results.push(result);
  process.stderr.write(
    `${name} ${person}: p50 ${result.p50Ms} ms, p95 ${result.p95Ms} ms, max ${result.maxMs} ms, ${rowsOf(last)} rows: ${passed ? 'pass' : 'FAIL'}\n`,
  );
  return last;
};

try {
  // The seed holds no category and the scoped role holds no users:schema-manage action.
  const scopedId = perfUuid('cc-audit-perf-scoped');
  const scopedRoleId = perfUuid('cc-audit-perf-role-scoped');
  await migrator.query(
    "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'users:schema-manage') ON CONFLICT DO NOTHING",
    [scopedRoleId],
  );
  await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
    [scopedId],
  ]);
  await migrator.query(
    'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
    [CUSTOMER_ID, SCHEMA_ID],
  );
  await migrator.query(
    `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
      etag,fields,read_at)
     VALUES($1,$2,$3,'Perf Category','"perf-1"',$4,clock_timestamp())`,
    [
      CUSTOMER_ID,
      SCHEMA_ID,
      SCHEMA_NAME,
      JSON.stringify([
        {
          fieldId: 'fld-perf-1',
          fieldName: FIELD_NAME,
          displayName: FIELD_NAME,
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 0,
        },
      ]),
    ],
  );
  await migrator.query(
    'UPDATE cc.users SET custom_schemas=$2::jsonb WHERE customer_id=$1',
    [CUSTOMER_ID, JSON.stringify({ [SCHEMA_NAME]: { [FIELD_NAME]: 'Perf' } })],
  );

  const userIds = Array.from(
    { length: USER_COUNT },
    (_, index) => `USER-${String(index + 1).padStart(6, '0')}`,
  );
  const userSelection = {
    terms: [],
    groups: [],
    additions: userIds,
    exceptions: [],
    changedAt: new Date().toISOString(),
  };
  const editIds = userIds.slice(0, EDIT_COUNT);
  const sessionFor = async (subject) => {
    const row = (
      await client.query(
        `SELECT id,display_name,permission_version,scope_revision
           FROM cc.application_principals
          WHERE issuer='https://perf.example.org' AND subject=$1`,
        [subject],
      )
    ).rows[0];
    assert.ok(row, `The seed holds the ${subject} person.`);
    const assetCoverage = (
      await client.query(
        `SELECT a.action,cc.asset_coverage($1::uuid,$2::integer,a.action) AS coverage
           FROM cc.asset_actions a
          WHERE cc.asset_coverage($1::uuid,$2::integer,a.action) IN ('all','scoped')
          ORDER BY a.action`,
        [row.id, row.permission_version],
      )
    ).rows.map((entry) => ({ action: entry.action, coverage: entry.coverage }));
    return {
      identity: {
        id: row.id,
        displayName: row.display_name,
        permissions: [],
        permissionVersion: row.permission_version,
        grants: [],
        preferences: {},
        assetCoverage,
        scopeRevision: row.scope_revision,
      },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      csrfToken: 'a'.repeat(64),
    };
  };
  const sessionScope = (session) => ({
    principalId: session.identity.id,
    revision: session.identity.scopeRevision,
    assetCoverage: session.identity.assetCoverage,
  });
  const readScopeOf = (session, action) => {
    const coverage = session.identity.assetCoverage.find(
      (entry) => entry.action === action,
    );
    if (coverage?.coverage === 'all') return { coverage: 'all' };
    assert.equal(coverage?.coverage, 'scoped');
    return {
      coverage: 'scoped',
      principalId: session.identity.id,
      actions: [action],
      revision: session.identity.scopeRevision,
      coversDomain: false,
    };
  };
  const database = {
    connection: {
      query: (text, values) => client.query(text, values),
    },
    transaction: async (run) => run(client),
  };
  const users = new UsersService(database, {}, {}, {}, {}, {}, previewFiles);
  // The whole-domain selection statement of the commit before S2-B7: no write test column and
  // no scope clause, the read a whole-domain person answered before this card.
  const baseSelectionStatement = (selection, limit = 100_001) => {
    const values = [CUSTOMER_ID];
    const add = adder(values);
    const chosen = selectionRowsClause(userDescriptor, selection, add);
    values.push(limit);
    return {
      text: `SELECT u.user_id,u.primary_email,u.custom_schemas,u.last_entity_sync FROM cc.user_sync_state s JOIN cc.users u ON u.customer_id=s.customer_id
      WHERE s.customer_id=$1 AND ${chosen} AND u.removed_at IS NULL
      ORDER BY u.user_id LIMIT $${values.length}`,
      values,
    };
  };

  for (const subject of ['scoped', 'domain']) {
    const session = await sessionFor(subject);
    const selectionStatement = selectionTargetsSql(
      readScopeOf(session, 'users:read'),
      CUSTOMER_ID,
      userSelection,
      100_001,
      sessionScope(session),
    );
    const selectionRows = await measure(
      'selection-preview',
      subject,
      (answer) => answer.rows.length,
      () => client.query(selectionStatement.text, selectionStatement.values),
    );
    if (subject === 'domain')
      assert.equal(selectionRows.rows.length, USER_COUNT);
    else
      assert.ok(
        selectionRows.rows.length > 0 && selectionRows.rows.length < USER_COUNT,
        'The scoped person reads only the selected users inside the collection.',
      );

    const editAnswer = await measure(
      'edit-preview-500',
      subject,
      (answer) => answer.users,
      async () => {
        const names = await users.previewUsersByIds(session, editIds);
        const values = await users.previewEditValues(session, editIds, [
          SCHEMA_NAME,
        ]);
        return { users: names.users.length, values: values.values.size };
      },
    );
    assert.equal(
      editAnswer.users,
      EDIT_COUNT,
      'The edit preview reads 500 users.',
    );

    const base = await users.previewBase(session);
    assert.ok(base, 'The preview base answers a connection.');
    const previewUsers = (
      await client.query(
        `SELECT user_id,primary_email,full_name,custom_schemas,last_entity_sync
           FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])
          ORDER BY user_id`,
        [CUSTOMER_ID, editIds],
      )
    ).rows.map((row) => ({
      userId: row.user_id,
      primaryEmail: row.primary_email,
      userName: row.full_name ?? null,
      customSchemas: row.custom_schemas ?? {},
      observedAt:
        row.last_entity_sync == null
          ? null
          : new Date(row.last_entity_sync).toISOString(),
      outsideWriteScope: false,
    }));
    const changes = checkedChanges(
      [
        {
          schemaName: SCHEMA_NAME,
          fieldName: FIELD_NAME,
          mode: 'set',
          values: ['Updated'],
        },
      ],
      base,
    );
    const targets = selectionPreviewTargets(previewUsers, changes, base);
    assert.equal(targets.length, EDIT_COUNT);
    const digest = previewDigest('selection', changes, targets);
    const category = base.categories.find(
      (entry) => entry.schemaName === SCHEMA_NAME,
    );
    assert.ok(category, 'The preview base holds the added category.');
    const written = await users.writeValuePreview(session, {
      customerId: base.customerId,
      generation: base.generation,
      source: 'selection',
      selection: { gridId: 'users', tabId: perfUuid(`tab-${subject}`) },
      changes,
      digest,
      targets,
      outsideCount: 0,
      fields: [
        {
          schemaName: SCHEMA_NAME,
          fieldName: FIELD_NAME,
          fieldType: 'STRING',
          multiValued: false,
        },
      ],
      etags: [{ schemaName: SCHEMA_NAME, etag: category.etag }],
      expiresMinutes: 15,
    });
    assert.equal(written.outcome, 'created', JSON.stringify(written));
    const previewId = written.preview.previewId;
    const page = await measure(
      'targets-page',
      subject,
      (answer) => answer.targets.length,
      () =>
        users.readValuePreviewTargets(
          session,
          previewId,
          null,
          null,
          PAGE_SIZE,
        ),
    );
    assert.equal(page.outcome, 'page', JSON.stringify(page));
    assert.equal(page.targets.length, PAGE_SIZE);

    const plan = await measure(
      'category-plan-base',
      subject,
      (answer) => answer.categories.length,
      async () =>
        (
          await client.query(
            'SELECT cc.read_category_plan_base($1,$2) AS result',
            [session.identity.id, session.identity.permissionVersion],
          )
        ).rows[0].result,
    );
    assert.equal(plan.categories.length, 1);
  }

  // The whole-domain preview statement of the base commit over the same 30,000 users.
  const baseStatement = baseSelectionStatement(userSelection);
  const baseRows = await measure(
    'selection-preview-base',
    'domain',
    (answer) => answer.rows.length,
    () => client.query(baseStatement.text, baseStatement.values),
  );
  assert.equal(baseRows.rows.length, USER_COUNT);

  const output = {
    seed: 'deployment/postgres/perf/audit/seed.sql (S3-B1)',
    selectedUsers: USER_COUNT,
    editUsers: EDIT_COUNT,
    warmups: WARMUPS,
    samples: SAMPLES,
    p95TargetMs: P95_TARGET_MS,
    results,
    failures,
  };
  if (outPath) await writeFile(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify(output, null, 2));
  assert.deepEqual(failures, [], `p95 above target: ${failures.join(' | ')}`);
} finally {
  await client.end().catch(() => undefined);
  await migrator.end().catch(() => undefined);
  await rm(artifactDirectory, { recursive: true, force: true }).catch(
    () => undefined,
  );
}
