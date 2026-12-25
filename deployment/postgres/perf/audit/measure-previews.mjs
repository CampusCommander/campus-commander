// Measure the update, command, and status preview reads, one update targets page, and the OrgUnit
// picker of docs/research/ou-scoped-access-s2-s3-technical-design.md section 3.16 as the
// application role on the S3-B1 audit seed (7,000 selected devices).
//
// Connection: AUDIT_PERF_APP_URL (for example postgresql://cc-app@127.0.0.1:5432/cc-app)
// with PGPASSWORD in the environment. The seed of deployment/postgres/perf/audit/seed.sql must
// be loaded into a fresh database first. Optional: --out <path> writes the JSON result.
//
// Run with the contracts test register so the SQL builders of the API resolve their workspace
// imports, from the repository root:
//   node --import ./libs/application-contracts/test-register.mjs \
//     deployment/postgres/perf/audit/measure-previews.mjs --out preview-results.json
//
// Each read runs 3 warm-up calls, then 20 measured calls. p50 is the median of the 20 samples,
// p95 is the nearest-rank 19th sample, and max is the largest sample. Each read passes when p95
// is under 1,000 ms. The preview cases time the preview selection statement with the read scope
// and the write test of the row (the SQL of DeviceUpdates.preview and DeviceActions.preview).
// The targets page times DeviceUpdates.targets with a frozen 100-target page and the duplicate
// Asset tag lookup. The picker times readOrgUnitTreeScope over the 38 seeded OrgUnits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  entitySelectionIdsSql,
  entityScopeTestSql,
} from '../../../../api/src/app/entity-kit/entity-sql.ts';
import { deviceDescriptor } from '../../../../api/src/app/devices/device-query.ts';
import {
  DeviceUpdates,
  countOutsideRead,
  editPreviewTargets,
  manifestDigest,
  previewFreezeSummary,
} from '../../../../api/src/app/devices/device-updates.ts';
import { DevicePreviewFiles } from '../../../../api/src/app/devices/device-preview-files.ts';
import { UserPreviewFiles } from '../../../../api/src/app/users/user-preview-files.ts';
import { readOrgUnitTreeScope } from '../../../../api/src/app/devices/device-org-unit-tree.ts';
import { selectionTargetsSql } from '../../../../api/src/app/users/user-query.ts';

const connectionString = process.env.AUDIT_PERF_APP_URL;
assert.ok(
  connectionString,
  'Set AUDIT_PERF_APP_URL to the application role connection.',
);
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const WARMUPS = 3;
const SAMPLES = 20;
const P95_TARGET_MS = 1000;
const PAGE_SIZE = 100;
const CUSTOMER_ID = 'C0auditperf01';
const SELECTED_COUNT = 7000;
const USER_COUNT = 30_000;

const perfUuid = (label) => {
  const hash = createHash('md5').update(label).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

const round = (value) => Number(value.toFixed(1));
const percentile = (sorted, fraction) =>
  sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];

const client = new pg.Client({
  connectionString,
  application_name: 'preview-perf',
});
await client.connect();
const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-preview-perf-'));
const previews = new DevicePreviewFiles(
  new UserPreviewFiles(artifactDirectory),
);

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
  const generation = 1;
  const ids = Array.from(
    { length: SELECTED_COUNT },
    (_, index) => `DEV-${String(index + 1).padStart(6, '0')}`,
  );
  const selection = {
    terms: [],
    groups: [],
    additions: ids,
    exceptions: [],
    changedAt: new Date().toISOString(),
  };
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
  const readScopeOf = (session, action = 'devices:read') => {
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
  const previewStatement = (session, actions) => {
    const scope = readScopeOf(session);
    return entitySelectionIdsSql(
      deviceDescriptor,
      scope,
      CUSTOMER_ID,
      selection,
      undefined,
      (values) =>
        `NOT (${entityScopeTestSql(deviceDescriptor, sessionScope(session), actions, values)}) AS outside_write_scope`,
    );
  };
  const paths = (
    await client.query(
      'SELECT org_unit_path FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_path',
      [CUSTOMER_ID],
    )
  ).rows.map((row) => row.org_unit_path);
  assert.equal(paths.length, 38, 'The seed holds 38 OrgUnits.');
  let databaseQueries = 0;
  const database = {
    connection: {
      query: (text, values) => {
        databaseQueries += 1;
        return client.query(text, values);
      },
    },
    transaction: async (run) => run(client),
  };
  const unusedJobStart = {
    start: async () => {
      throw new Error('A targets page starts no job.');
    },
  };
  const updates = new DeviceUpdates(
    database,
    {
      get: async () => null,
      addMembers: async () => [],
      removeMembers: async () => undefined,
    },
    {},
    { previews, jobStart: unusedJobStart },
  );

  for (const subject of ['scoped', 'domain']) {
    const session = await sessionFor(subject);
    const selections = {
      update: previewStatement(session, [
        'devices:bulk-actions',
        'devices:write',
      ]),
      command: previewStatement(session, [
        'devices:bulk-actions',
        'devices:commands',
      ]),
      status: previewStatement(session, [
        'devices:bulk-actions',
        'devices:status',
      ]),
    };
    let updateRows = [];
    for (const [action, label] of [
      ['update', 'update-preview'],
      ['command', 'command-preview'],
      ['status', 'status-preview'],
    ]) {
      const statement = selections[action];
      const answer = await measure(
        label,
        subject,
        (result) => result.rows.length,
        () => client.query(statement.text, statement.values),
      );
      assert.ok(answer.rows.length > 0, `${label} returns rows.`);
      if (subject === 'domain')
        assert.equal(
          answer.rows.length,
          SELECTED_COUNT,
          'The domain person reads 7,000 rows.',
        );
      else
        assert.ok(
          answer.rows.length > 0 && answer.rows.length < SELECTED_COUNT,
          'The scoped person reads only the selected devices inside the collection.',
        );
      if (action === 'update') {
        updateRows = answer.rows;
      }
    }

    // Freeze one edit preview of Asset tag changes over the same rows for the targets page.
    const rowIds = updateRows.map((row) => row.device_id);
    const tags = new Map(
      (
        await client.query(
          'SELECT d.device_id,d.asset_tag FROM cc.devices d WHERE d.customer_id=$1 AND d.device_id=ANY($2::text[])',
          [CUSTOMER_ID, rowIds],
        )
      ).rows.map((row) => [row.device_id, row.asset_tag]),
    );
    const rowsWithTags = updateRows.map((row) => ({
      ...row,
      asset_tag: tags.get(row.device_id) ?? null,
    }));
    const edits = rowIds.map((deviceId) => ({
      deviceId,
      field: 'annotatedAssetId',
      mode: 'replace',
      value: `PERF-${deviceId}`,
      baselineValue: tags.get(deviceId),
    }));
    const targets = editPreviewTargets(rowsWithTags, edits);
    assert.equal(targets.length, rowIds.length);
    const previewId = `33333333-3333-4333-8333-${String(subject === 'domain' ? 1 : 2).padStart(12, '0')}`;
    const summary = previewFreezeSummary({
      action: 'annotated-location',
      actionVersion: 3,
      deprovisionReason: null,
      changes: null,
      fieldChanges: targets.reduce(
        (count, target) =>
          count +
          target.fields.filter((field) => field.disposition === 'eligible')
            .length,
        0,
      ),
      targets,
      outsideAccessCount: countOutsideRead(
        readScopeOf(session),
        updateRows,
        ids,
      ),
      digest: manifestDigest(targets),
      displayId: 'PV-901',
      preparedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      createdBy: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      customerId: CUSTOMER_ID,
      generation,
      scopeRevision: session.identity.scopeRevision,
      refreshJobId: null,
    });
    await previews.write(previewId, targets, summary);
    databaseQueries = 0;
    const page = await measure(
      'targets-page',
      subject,
      (answer) => answer.targets.length,
      () =>
        updates.targets(session, previewId, undefined, undefined, PAGE_SIZE),
    );
    assert.ok(page.targets.length > 0);
    assert.equal(
      databaseQueries,
      WARMUPS + SAMPLES,
      'The targets page runs one duplicate Asset tag lookup.',
    );
    await measure(
      'picker',
      subject,
      (scope) => scope.size,
      () =>
        readOrgUnitTreeScope(
          { query: (text, values) => client.query(text, values) },
          session,
          paths,
          { read: 'devices:read', write: 'devices:write' },
        ),
    );

    // S2-B7: the user value preview selection read over all 30,000 seeded users.
    const userStatement = selectionTargetsSql(
      readScopeOf(session, 'users:read'),
      CUSTOMER_ID,
      userSelection,
      100_001,
      sessionScope(session),
    );
    const userRows = await measure(
      'user-value-preview',
      subject,
      (result) => result.rows.length,
      () => client.query(userStatement.text, userStatement.values),
    );
    if (subject === 'domain')
      assert.equal(
        userRows.rows.length,
        USER_COUNT,
        'The domain person reads 30,000 users.',
      );
    else
      assert.ok(
        userRows.rows.length > 0 && userRows.rows.length < USER_COUNT,
        'The scoped person reads only the selected users inside the collection.',
      );
  }
  const output = {
    seed: 'deployment/postgres/perf/audit/seed.sql (S3-B1)',
    selectedDevices: SELECTED_COUNT,
    selectedUsers: USER_COUNT,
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
  await rm(artifactDirectory, { recursive: true, force: true }).catch(
    () => undefined,
  );
}
