import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceOrgUnitTreeSchema } from '../../libs/application-contracts/src/lib/device-org-unit-tree.ts';
import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  userAccountActionsSchema,
  userAccountJobReceiptSchema,
  userAccountPreviewSchema,
  userAccountTargetsPageSchema,
  userAttributeJobReceiptSchema,
  userAttributePreviewSchema,
  userAttributeTargetsPageSchema,
} from '../../libs/application-contracts/src/lib/users.ts';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { accountDirectory } from '../../worker/src/user-account-job.fixture.mjs';
import { clearJobs } from './job-cleanup.mjs';
import { clearAccessRows } from './access-cleanup.mjs';

const require = createRequire(import.meta.url);

/**
 * S2-B7: the database-backed HTTP regressions of the user attribute preview routes. The
 * controller, service, SQL gates, preview files, and the job config write are real. Only the
 * session guard and the cache selection store are controlled here. No check calls Google.
 *
 * Users S4-B4 adds the account previews, their confirm, the destination picker, and the action
 * list on the same harness (`checkAccountActions`).
 */
export async function qualifyUserAttributePreviewRoutes({
  runtime,
  migrator,
  issuer,
}) {
  const { Module, ForbiddenException } = require('@nestjs/common');
  const { Test } = require('@nestjs/testing');
  const { Pool } = require('pg');
  const [
    { UsersController },
    { UsersService },
    { ApplicationExceptionFilter, securityHeaders },
    { AuthGuard },
    { DatabaseService },
    { UserPreviewFiles },
    { JobStart },
    { createJobFileStore },
  ] = await Promise.all([
    import('../../api/src/app/users/users.controller.ts'),
    import('../../api/src/app/users/users.service.ts'),
    import('../../api/src/app/security.ts'),
    import('../../api/src/app/auth/auth.guard.ts'),
    import('../../api/src/app/database/database.service.ts'),
    import('../../api/src/app/users/user-preview-files.ts'),
    import('../../api/src/app/jobs/job-start.ts'),
    import('../../libs/job-files/src/index.ts'),
  ]);

  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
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
  const one = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const all = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
  const callRuntime = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]?.result);

  const principals = [];
  const accessIds = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  const jobIds = [];
  const userIds = [
    's2b7-prev-smith',
    's2b7-prev-student',
    's2b7-prev-jones',
    's2b7-prev-moved',
    's2b7-prev-deleted',
  ];
  const schemaId = 'schema=StudentInfo';
  const orgUnitsBefore =
    (
      await one(
        "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
        [customer],
      )
    )?.rows ?? [];
  const hierarchyBefore =
    (
      await one(
        'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
        [customer],
      )
    )?.row ?? null;
  const hadSyncState =
    (
      await one(
        'SELECT count(*)::integer AS n FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).n > 0;

  const makePrincipal = async (
    label,
    grants = [],
    scope = { kind: 'platform' },
  ) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,permission_version,enabled) VALUES($1,$2,$3,$4,$5,$6)',
      [
        id,
        issuer,
        `s2b7-prev-${label}-${id}`,
        `S2B7 Preview ${label}`,
        1,
        true,
      ],
    );
    principals.push(id);
    accessIds.principals.push(id);
    for (const action of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const makeRole = async (name, actions) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
      [id, name],
    );
    accessIds.roles.push(id);
    for (const action of actions)
      await migrator.query(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const makeCollection = async (name, entries) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    accessIds.collections.push(id);
    for (const [unitId, includeDescendants] of entries)
      await migrator.query(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, unitId, includeDescendants, customer],
      );
    return id;
  };
  const assign = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    accessIds.assignments.push(id);
    return id;
  };
  const recompute = (ids) =>
    migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);

  // Fixture OrgUnits, category, users, and access rows.
  await migrator.query('DELETE FROM cc.org_units WHERE customer_id=$1', [
    customer,
  ]);
  for (const [id, path, parent, name] of [
    ['s2b7-prev-root', '/', null, 'District'],
    ['s2b7-prev-schools', '/Schools', 's2b7-prev-root', 'Schools'],
    ['s2b7-prev-smith-unit', '/Schools/Smith', 's2b7-prev-schools', 'Smith'],
    [
      's2b7-prev-students-unit',
      '/Schools/Smith/Students',
      's2b7-prev-smith-unit',
      'Students',
    ],
    ['s2b7-prev-jones-unit', '/Schools/Jones', 's2b7-prev-schools', 'Jones'],
  ])
    await migrator.query(
      'INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name) VALUES($1,$2,$3,$4,$5)',
      [customer, id, path, parent, name],
    );
  const smithCollection = await makeCollection('S2B7 preview Smith', [
    ['s2b7-prev-smith-unit', true],
  ]);
  const jonesCollection = await makeCollection('S2B7 preview Jones', [
    ['s2b7-prev-jones-unit', false],
  ]);
  const writeRoleId = await makeRole('S2B7 preview writer', [
    'users:read',
    'users:write',
    'users:bulk-actions',
  ]);
  const writeOnlyRoleId = await makeRole('S2B7 preview write only', [
    'users:read',
    'users:write',
  ]);
  const bulkRoleId = await makeRole('S2B7 preview bulk', [
    'users:read',
    'users:bulk-actions',
  ]);
  const readRoleId = await makeRole('S2B7 preview reader', ['users:read']);
  const writer = await makePrincipal('writer');
  await assign(writer, writeRoleId, smithCollection);
  const writerOnly = await makePrincipal('writer-only');
  await assign(writerOnly, writeOnlyRoleId, smithCollection);
  const split = await makePrincipal('split');
  await assign(split, writeOnlyRoleId, smithCollection);
  await assign(split, bulkRoleId, jonesCollection);
  const readerOnly = await makePrincipal('reader-only');
  await assign(readerOnly, readRoleId, smithCollection);
  const noRead = await makePrincipal('no-read', ['users:write'], {
    kind: 'platform',
  });
  const schemaOnly = await makePrincipal(
    'schema-only',
    ['users:schema-manage'],
    {
      kind: 'platform',
    },
  );
  const accessAdmin = await makePrincipal('access-admin', [
    'platform-users:manage',
  ]);
  await recompute([writer, writerOnly, split, readerOnly]);

  if (!hadSyncState)
    await migrator.query(
      `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
       VALUES($1,$2,clock_timestamp(),0) ON CONFLICT(customer_id) DO NOTHING`,
      [customer, generation],
    );
  await migrator.query(
    `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
      etag,fields,read_at)
     VALUES($1,$2,'StudentInfo','Student info','"etag-1"',$3,clock_timestamp())`,
    [
      customer,
      schemaId,
      JSON.stringify([
        {
          fieldId: 'fld-prev-1',
          fieldName: 'Homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 0,
        },
        {
          fieldId: 'fld-prev-2',
          fieldName: 'Programs',
          displayName: 'Programs',
          fieldType: 'STRING',
          multiValued: true,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 0,
        },
      ]),
    ],
  );
  for (const [id, path, name, schemas, removed] of [
    [
      's2b7-prev-smith',
      '/Schools/Smith',
      'Smith Student',
      { StudentInfo: { Homeroom: 'B11', Programs: [{ value: 'ELL' }] } },
      null,
    ],
    [
      's2b7-prev-student',
      '/Schools/Smith/Students',
      'Smith Student Two',
      { StudentInfo: { Homeroom: 'B21' } },
      null,
    ],
    [
      's2b7-prev-jones',
      '/Schools/Jones',
      'Jones Student',
      { StudentInfo: { Homeroom: 'J11' } },
      null,
    ],
    [
      's2b7-prev-moved',
      '/Schools/Jones',
      'Moved Student',
      { StudentInfo: { Homeroom: 'M11' } },
      null,
    ],
    [
      's2b7-prev-deleted',
      '/Schools/Smith',
      'Deleted Student',
      { StudentInfo: { Homeroom: 'D11' } },
      new Date().toISOString(),
    ],
  ])
    await migrator.query(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,archived,
        two_step_enrolled,custom_schemas,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,$5,false,false,true,$6,clock_timestamp(),$7)`,
      [
        customer,
        id,
        `${id}@example.org`,
        path,
        name,
        JSON.stringify(schemas),
        removed,
      ],
    );

  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-preview-http-'));
  await chmod(artifactDirectory, 0o700);
  const previewFiles = new UserPreviewFiles(artifactDirectory);
  // Each transaction has its own runtime session, as in production, so two requests can overlap.
  const { host, port, user, password } = runtime.connectionParameters;
  const pool = new Pool({
    host,
    port,
    user,
    password,
    database: runtime.connectionParameters.database,
    max: 4,
  });
  pool.on('error', () => undefined);
  const database = new DatabaseService({ deployment: undefined });
  database.pool = pool;
  const starts = [];
  /** The workflow engine. A check sets `run` to act on a start. */
  const engine = { run: async () => undefined };
  const jobStart = new JobStart({
    database,
    orchestration: {
      async startJobExecution(input) {
        starts.push(input);
        await engine.run(input);
        return `kestra-${randomUUID()}`;
      },
    },
    location: artifactDirectory,
    installerBatchConcurrency: null,
    store: async (location) => createJobFileStore({ location }),
  });
  const orchestration = {
    async startUserSync() {
      return 'execution-1';
    },
    async startEntitySync() {
      return 'execution-2';
    },
  };
  const selections = new Map();
  /** The start claims of the directory sync. */
  const claims = new Map();
  const cache = {
    async get(key) {
      if (typeof key === 'string' && key.startsWith('cc:user-selection:')) {
        const [, , actorId, gridId, tabId] = key.split(':');
        const state = selections.get(`${actorId}|${gridId}|${tabId}`);
        return state ? JSON.stringify(state) : null;
      }
      return claims.get(key) ?? null;
    },
    async reserve(key, owner) {
      if (claims.has(key)) return false;
      claims.set(key, owner);
      return true;
    },
    async replace(key, expected, value) {
      if (claims.get(key) !== expected) return false;
      claims.set(key, value);
      return true;
    },
    async release(key, owner) {
      if (claims.get(key) === owner) claims.delete(key);
    },
    async getMany(keys) {
      return keys.map(() => null);
    },
    async remove() {
      return undefined;
    },
    async replaceList() {
      return undefined;
    },
    async listSlice() {
      return { length: 0, ids: [] };
    },
  };
  const auth = {
    async authorize() {
      return undefined;
    },
    async authorizeCoverage(session, action) {
      const answer = await one(
        'SELECT cc.asset_coverage($1,$2,$3) AS coverage',
        [session.identity.id, session.identity.permissionVersion, action],
      );
      const coverage = answer?.coverage;
      if (coverage !== 'all' && coverage !== 'scoped')
        throw new ForbiddenException({ reason: 'forbidden' });
      return coverage;
    },
  };
  const google = {
    async userReadCredential() {
      throw new Error('No Google calls permitted');
    },
    async checkHealth() {
      throw new Error('No Google calls permitted');
    },
  };
  const tokens = {
    CacheService: class CacheService {},
    DatabaseService: class DatabaseService {},
    AuthService: class AuthService {},
    GoogleConnectionService: class GoogleConnectionService {},
  };
  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, tokens.AuthService],
    UsersController,
  );
  class UserPreviewHttpModule {}
  Module({
    controllers: [UsersController],
    providers: [
      {
        provide: UsersService,
        useValue: new UsersService(
          database,
          orchestration,
          cache,
          auth,
          google,
          jobStart,
          previewFiles,
        ),
      },
      { provide: tokens.AuthService, useValue: auth },
    ],
  })(UserPreviewHttpModule);
  /** The session of each open request, by the name that the request sends. */
  const sessions = new Map();
  const moduleRef = await Test.createTestingModule({
    imports: [UserPreviewHttpModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = sessions.get(request.headers['x-test-session']);
        request.correlationId = randomUUID();
        return true;
      },
    })
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const identityOf = async (id, displayName) => {
    const state = await one(
      'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
      [id],
    );
    const assetCoverage = [];
    for (const action of [
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:reset-password',
      'users:export',
      'users:schema-manage',
    ]) {
      const row = await one('SELECT cc.asset_coverage($1,$2,$3) AS coverage', [
        id,
        state.permission_version,
        action,
      ]);
      if (row?.coverage) assetCoverage.push({ action, coverage: row.coverage });
    }
    return {
      identity: {
        id,
        displayName,
        permissions: [],
        permissionVersion: state.permission_version,
        grants: [],
        assetCoverage,
        scopeRevision: state.scope_revision,
        preferences: { theme: 'system', navigationCollapsed: false },
      },
      expiresAt: '2027-01-01T00:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    };
  };
  /** One request with its complete answer. */
  const exchange = async (method, path, body, session) => {
    const name = randomUUID();
    sessions.set(name, session);
    try {
      const response = await fetch(`${origin}/api/users${path}`, {
        method,
        headers: {
          'x-test-session': name,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        text: await response.text(),
      };
    } finally {
      sessions.delete(name);
    }
  };
  const request = async (...values) => {
    const { status, text } = await exchange(...values);
    let parsed = null;
    try {
      parsed = text.length ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status, body: parsed };
  };
  const selectionBody = (tabId, changes) => ({
    gridId: 'users',
    tabId,
    changes: changes ?? [
      {
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        mode: 'set',
        values: ['B12'],
      },
    ],
  });
  const editBody = (edits) => ({
    edits: edits ?? [
      {
        userId: 's2b7-prev-smith',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
    ],
  });
  const edit = (userId, overrides = {}) => ({
    userId,
    attribute: 'attr:StudentInfo.Homeroom',
    mode: 'set',
    values: ['B12'],
    baselineValue: 'B11',
    ...overrides,
  });
  const select = (actorId, tabId, state) =>
    selections.set(`${actorId}|users|${tabId}`, {
      terms: [],
      additions: [],
      exceptions: [],
      changedAt: new Date().toISOString(),
      ...state,
    });
  const storedText = async (previewId) => {
    let text = '';
    const walk = async (directory) => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else text += await readFile(full, 'utf8');
      }
    };
    await walk(join(artifactDirectory, 'previews', previewId));
    return text;
  };
  const assertNoJones = (text, where) => {
    for (const token of [
      's2b7-prev-jones',
      's2b7-prev-moved',
      's2b7-prev-deleted',
      's2b7-prev-unknown',
      'Jones Student',
      'Moved Student',
      'Deleted Student',
      '/Schools/Jones',
      'jones@example.org',
      'moved@example.org',
    ])
      assert.equal(
        String(text).includes(token),
        false,
        `${where} names ${token}`,
      );
  };
  const countFields = (preview) => ({
    attributeChanges: preview.attributeChanges,
    selected: preview.selected,
    eligible: preview.eligible,
    unchanged: preview.unchanged,
    conflicts: preview.conflicts,
    excluded: preview.excluded,
  });
  const jobCountFor = async (actorId) =>
    Number(
      (
        await one(
          "SELECT count(*)::integer AS n FROM cc.jobs WHERE requested_by=$1 AND type='userAttributeUpdate'",
          [actorId],
        )
      ).n,
    );
  const collectionEntries = (includeDescendants) => [
    { orgUnitId: 's2b7-prev-smith-unit', includeDescendants },
  ];
  const saveCollection = (expected, includeDescendants) =>
    callRuntime(
      'SELECT cc.save_org_unit_collection($1,1,$2,$3,$4,$5::jsonb,$6) AS result',
      [
        accessAdmin,
        smithCollection,
        expected,
        'S2B7 preview Smith',
        JSON.stringify(collectionEntries(includeDescendants)),
        randomUUID(),
      ],
    );

  try {
    await check(
      'S2B7 a scoped Smith selection preview returns Smith rows, counts outside explicit IDs, and names no Jones user in any answer or stored file',
      async () => {
        const tabId = randomUUID();
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        select(writer, tabId, {
          additions: [
            's2b7-prev-smith',
            's2b7-prev-jones',
            's2b7-prev-deleted',
            's2b7-prev-unknown',
          ],
        });
        const answer = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.equal(preview.source, 'selection');
        assert.deepEqual(countFields(preview), {
          attributeChanges: 1,
          selected: 4,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 3,
        });
        assertNoJones(JSON.stringify(answer.body), 'the selection answer');
        assertNoJones(
          await storedText(preview.previewId),
          'a stored preview file',
        );
        const read = await request(
          'GET',
          `/attribute-previews/${preview.previewId}`,
          undefined,
          writerSession,
        );
        assert.equal(read.status, 200, JSON.stringify(read.body));
        assert.deepEqual(
          countFields(userAttributePreviewSchema.parse(read.body)),
          countFields(preview),
        );
        assertNoJones(JSON.stringify(read.body), 'the preview read');
        const targets = await request(
          'GET',
          `/attribute-previews/${preview.previewId}/targets`,
          undefined,
          writerSession,
        );
        assert.equal(targets.status, 200, JSON.stringify(targets.body));
        const page = userAttributeTargetsPageSchema.parse(targets.body);
        assert.deepEqual(
          page.targets.map((target) => [target.userId, target.disposition]),
          [['s2b7-prev-smith', 'eligible']],
        );
        assert.equal(page.nextCursor, null);
        assertNoJones(JSON.stringify(targets.body), 'the targets page');
        assert.equal(starts.length, 0);
      },
    );

    await check(
      'S2B7 a moved, a deleted, and an unknown user give equal counts, an exception ID adds none, and a filter selection adds nothing',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        for (const [label, id] of [
          ['outside', 's2b7-prev-jones'],
          ['moved', 's2b7-prev-moved'],
          ['deleted', 's2b7-prev-deleted'],
          ['unknown', 's2b7-prev-unknown'],
        ]) {
          const tabId = randomUUID();
          select(writer, tabId, { additions: [id] });
          const answer = await request(
            'POST',
            '/attribute-previews',
            selectionBody(tabId),
            writerSession,
          );
          assert.equal(
            answer.status,
            201,
            `${label} ${JSON.stringify(answer.body)}`,
          );
          const preview = userAttributePreviewSchema.parse(answer.body);
          assert.deepEqual(
            countFields(preview),
            {
              attributeChanges: 0,
              selected: 1,
              eligible: 0,
              unchanged: 0,
              conflicts: 0,
              excluded: 1,
            },
            label,
          );
          assertNoJones(JSON.stringify(answer.body), `the ${label} answer`);
        }
        const exceptedTab = randomUUID();
        select(writer, exceptedTab, {
          additions: ['s2b7-prev-smith', 's2b7-prev-unknown'],
          exceptions: ['s2b7-prev-unknown'],
        });
        const excepted = await request(
          'POST',
          '/attribute-previews',
          selectionBody(exceptedTab),
          writerSession,
        );
        assert.equal(excepted.status, 201, JSON.stringify(excepted.body));
        assert.deepEqual(
          countFields(userAttributePreviewSchema.parse(excepted.body)),
          {
            attributeChanges: 1,
            selected: 1,
            eligible: 1,
            unchanged: 0,
            conflicts: 0,
            excluded: 0,
          },
        );
        const filterTab = randomUUID();
        selections.set(`${writer}|users|${filterTab}`, {
          terms: [[{ field: 'status', operator: 'is', values: ['active'] }]],
          additions: [],
          exceptions: [],
          changedAt: new Date().toISOString(),
        });
        const filtered = await request(
          'POST',
          '/attribute-previews',
          selectionBody(filterTab),
          writerSession,
        );
        assert.equal(filtered.status, 201, JSON.stringify(filtered.body));
        const filterPreview = userAttributePreviewSchema.parse(filtered.body);
        assert.equal(filterPreview.excluded, 0);
        assert.equal(filterPreview.selected, 2);
        assertNoJones(JSON.stringify(filtered.body), 'the filter answer');
      },
    );

    await check(
      'S2B7 a scoped Smith edit list counts outside users without naming them',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const answer = await request(
          'POST',
          '/attribute-previews',
          editBody([
            edit('s2b7-prev-smith'),
            edit('s2b7-prev-jones', { values: ['J12'], baselineValue: 'J11' }),
            edit('s2b7-prev-deleted', { baselineValue: 'D11' }),
            edit('s2b7-prev-unknown', { baselineValue: 'U11' }),
          ]),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.equal(preview.source, 'edit-list');
        assert.equal(preview.changes, null);
        assert.deepEqual(countFields(preview), {
          attributeChanges: 1,
          selected: 4,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 3,
        });
        assertNoJones(JSON.stringify(answer.body), 'the edit answer');
        assertNoJones(
          await storedText(preview.previewId),
          'a stored edit file',
        );
        const targets = await request(
          'GET',
          `/attribute-previews/${preview.previewId}/targets`,
          undefined,
          writerSession,
        );
        assert.equal(targets.status, 200, JSON.stringify(targets.body));
        const page = userAttributeTargetsPageSchema.parse(targets.body);
        assert.deepEqual(
          page.targets.map((target) => [target.userId, target.disposition]),
          [['s2b7-prev-smith', 'eligible']],
        );
        assertNoJones(JSON.stringify(targets.body), 'the edit targets page');
      },
    );

    await check(
      'S2B7 write in one collection and bulk in another excludes a selection row and lets the edit list row through',
      async () => {
        const splitSession = await identityOf(split, 'S2B7 Split');
        const tabId = randomUUID();
        select(split, tabId, { additions: ['s2b7-prev-smith'] });
        const selection = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          splitSession,
        );
        assert.equal(selection.status, 201, JSON.stringify(selection.body));
        const selectionPreview = userAttributePreviewSchema.parse(
          selection.body,
        );
        assert.deepEqual(countFields(selectionPreview), {
          attributeChanges: 0,
          selected: 1,
          eligible: 0,
          unchanged: 0,
          conflicts: 0,
          excluded: 1,
        });
        const targets = await request(
          'GET',
          `/attribute-previews/${selectionPreview.previewId}/targets`,
          undefined,
          splitSession,
        );
        assert.equal(targets.status, 200, JSON.stringify(targets.body));
        const page = userAttributeTargetsPageSchema.parse(targets.body);
        assert.deepEqual(
          page.targets.map((target) => [target.userId, target.disposition]),
          [['s2b7-prev-smith', 'excluded']],
        );
        const editList = await request(
          'POST',
          '/attribute-previews',
          editBody([edit('s2b7-prev-smith')]),
          splitSession,
        );
        assert.equal(editList.status, 201, JSON.stringify(editList.body));
        assert.deepEqual(
          countFields(userAttributePreviewSchema.parse(editList.body)),
          {
            attributeChanges: 1,
            selected: 1,
            eligible: 1,
            unchanged: 0,
            conflicts: 0,
            excluded: 0,
          },
        );
      },
    );

    await check(
      'S2B7 write without bulk opens the edit list only, and a missing action answers 403 and stores nothing',
      async () => {
        const writerOnlySession = await identityOf(
          writerOnly,
          'S2B7 Writer Only',
        );
        const tabId = randomUUID();
        select(writerOnly, tabId, { additions: ['s2b7-prev-smith'] });
        const refusedSelection = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerOnlySession,
        );
        assert.equal(
          refusedSelection.status,
          403,
          JSON.stringify(refusedSelection.body),
        );
        assert.deepEqual(refusedSelection.body, { reason: 'forbidden' });
        const allowedEdit = await request(
          'POST',
          '/attribute-previews',
          editBody([edit('s2b7-prev-smith')]),
          writerOnlySession,
        );
        assert.equal(allowedEdit.status, 201, JSON.stringify(allowedEdit.body));
        for (const [label, actor] of [
          ['no read', noRead],
          ['schema manage only', schemaOnly],
          ['read only', readerOnly],
        ]) {
          const session = await identityOf(actor, `S2B7 ${label}`);
          const answer = await request(
            'POST',
            '/attribute-previews',
            selectionBody(randomUUID()),
            session,
          );
          assert.equal(
            answer.status,
            403,
            `${label} ${JSON.stringify(answer.body)}`,
          );
          assert.deepEqual(answer.body, { reason: 'forbidden' });
        }
      },
    );

    await check(
      'S2B7 an excluded user with a full value list refuses nothing, while the same change refuses an eligible user',
      async () => {
        const splitSession = await identityOf(split, 'S2B7 Split');
        const many = Array.from({ length: 150 }, (_, index) => `P${index}`);
        const addPrograms = [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Programs',
            mode: 'add',
            values: many,
          },
        ];
        const excludedTab = randomUUID();
        select(split, excludedTab, { additions: ['s2b7-prev-jones'] });
        const excluded = await request(
          'POST',
          '/attribute-previews',
          selectionBody(excludedTab, addPrograms),
          splitSession,
        );
        assert.equal(excluded.status, 201, JSON.stringify(excluded.body));
        const excludedPreview = userAttributePreviewSchema.parse(excluded.body);
        assert.deepEqual(countFields(excludedPreview), {
          attributeChanges: 0,
          selected: 1,
          eligible: 0,
          unchanged: 0,
          conflicts: 0,
          excluded: 1,
        });
        const excludedTargets = await request(
          'GET',
          `/attribute-previews/${excludedPreview.previewId}/targets`,
          undefined,
          splitSession,
        );
        assert.equal(
          excludedTargets.status,
          200,
          JSON.stringify(excludedTargets.body),
        );
        const page = userAttributeTargetsPageSchema.parse(excludedTargets.body);
        assert.equal(page.targets[0].disposition, 'excluded');
        assert.equal(page.targets[0].newValue, null);
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const eligibleTab = randomUUID();
        select(writer, eligibleTab, { additions: ['s2b7-prev-smith'] });
        const eligible = await request(
          'POST',
          '/attribute-previews',
          selectionBody(eligibleTab, addPrograms),
          writerSession,
        );
        assert.equal(eligible.status, 422, JSON.stringify(eligible.body));
        assert.equal(eligible.body.reason, 'invalid-value');
      },
    );

    await check(
      'S2B7 a preview with only excluded users answers nothing-to-update at the confirm and creates no job',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const tabId = randomUUID();
        select(writer, tabId, { additions: ['s2b7-prev-jones'] });
        const answer = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.deepEqual(countFields(preview), {
          attributeChanges: 0,
          selected: 1,
          eligible: 0,
          unchanged: 0,
          conflicts: 0,
          excluded: 1,
        });
        const before = await jobCountFor(writer);
        const confirm = await request(
          'POST',
          `/attribute-previews/${preview.previewId}/confirm`,
          { manifestDigest: preview.manifestDigest, acknowledged: true },
          writerSession,
        );
        assert.equal(confirm.status, 422, JSON.stringify(confirm.body));
        assert.deepEqual(confirm.body, { reason: 'nothing-to-update' });
        assert.equal(await jobCountFor(writer), before);
      },
    );

    await check(
      'S2B7 both GET routes answer 409 scope-changed after an access save, with no target file read, and the SQL confirm owns the same answer',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const tabId = randomUUID();
        select(writer, tabId, { additions: ['s2b7-prev-smith'] });
        const answer = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.equal(preview.eligible, 1);
        const saved = await saveCollection(1, false);
        assert.ok(saved?.collection, JSON.stringify(saved));
        const movedSession = await identityOf(writer, 'S2B7 Writer');
        assert.notEqual(
          movedSession.identity.scopeRevision,
          writerSession.identity.scopeRevision,
        );
        const summary = await request(
          'GET',
          `/attribute-previews/${preview.previewId}`,
          undefined,
          movedSession,
        );
        assert.equal(summary.status, 409, JSON.stringify(summary.body));
        assert.deepEqual(summary.body, { reason: 'scope-changed' });
        let targetReads = 0;
        const original = previewFiles.readJson.bind(previewFiles);
        previewFiles.readJson = async (...args) => {
          if (String(args[1]).startsWith('targets')) targetReads += 1;
          return original(...args);
        };
        try {
          const page = await request(
            'GET',
            `/attribute-previews/${preview.previewId}/targets`,
            undefined,
            movedSession,
          );
          assert.equal(page.status, 409, JSON.stringify(page.body));
          assert.deepEqual(page.body, { reason: 'scope-changed' });
          assert.equal(targetReads, 0);
        } finally {
          previewFiles.readJson = original;
        }
        const before = await jobCountFor(writer);
        const confirm = await request(
          'POST',
          `/attribute-previews/${preview.previewId}/confirm`,
          { manifestDigest: preview.manifestDigest, acknowledged: true },
          movedSession,
        );
        assert.equal(confirm.status, 409, JSON.stringify(confirm.body));
        assert.deepEqual(confirm.body, { reason: 'scope-changed' });
        assert.equal(await jobCountFor(writer), before);
        const widened = await saveCollection(2, true);
        assert.ok(widened?.collection, JSON.stringify(widened));
      },
    );

    await check(
      'S2B7 the complete chain previews, confirms, starts the value job with data.recorded, screens a user who leaves scope, and runs a schedule after a partial scope loss',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const tabId = randomUUID();
        select(writer, tabId, { additions: ['s2b7-prev-smith'] });
        const answer = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.equal(preview.eligible, 1);
        const confirmed = await request(
          'POST',
          `/attribute-previews/${preview.previewId}/confirm`,
          { manifestDigest: preview.manifestDigest, acknowledged: true },
          writerSession,
        );
        assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
        const receipt = userAttributeJobReceiptSchema.parse(confirmed.body);
        jobIds.push(receipt.jobId);
        assert.equal(receipt.status, 'accepted');
        assert.equal(receipt.userCount, 1);
        assert.equal(receipt.changeCount, 1);
        const config = JSON.parse(
          await readFile(
            join(artifactDirectory, 'jobs', receipt.jobId, 'jobConfig.json'),
            'utf8',
          ),
        );
        assert.equal(config.jobId, receipt.jobId);
        assert.equal(config.options.source, 'selection');
        assert.equal(config.data.users.length, 1);
        const recordedKeys = Object.keys(config.data.recorded);
        assert.deepEqual(recordedKeys, ['s2b7-prev-smith']);
        assert.deepEqual(config.data.recorded['s2b7-prev-smith'], {
          orgUnitPath: '/Schools/Smith',
          name: 'Smith Student',
        });
        assert.deepEqual(
          await one(
            'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [receipt.jobId],
          ),
          { target_org_unit_paths: ['/Schools/Smith'] },
        );

        const steps = ['updateApiData', 'verifyApiData', 'updateEntityCache'];
        const started = await callRuntime(
          'SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result',
          [customer, receipt.jobId, 'start', `kestra-${randomUUID()}`, steps],
        );
        assert.ok(started.executionId, JSON.stringify(started));
        assert.equal(started.failure, undefined, JSON.stringify(started));

        // The user leaves the Smith scope after the confirm: the start screen marks the user outside.
        await migrator.query(
          "UPDATE cc.users SET org_unit_path='/Schools/Jones' WHERE customer_id=$1 AND user_id='s2b7-prev-smith'",
          [customer],
        );
        const movedScreen = await runtime.query(
          'SELECT item_id,current_path,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
          [
            customer,
            started.executionId,
            JSON.stringify([
              {
                id: 's2b7-prev-smith',
                entity: 'user',
                path: '/Schools/Smith',
                actions: ['users:write'],
              },
            ]),
          ],
        );
        assert.deepEqual(movedScreen.rows, [
          {
            item_id: 's2b7-prev-smith',
            current_path: '/Schools/Jones',
            outside: true,
          },
        ]);
        for (const step of (
          await runtime.query(
            'SELECT step_name,status FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY step_name',
            [started.executionId],
          )
        ).rows) {
          if (step.status === 'pending')
            await callRuntime(
              'SELECT cc.start_job_execution_step($1,$2,$3,$4) AS result',
              [customer, started.executionId, step.step_name, null],
            );
          if (step.status === 'pending' || step.status === 'running')
            await callRuntime(
              'SELECT cc.finish_job_execution_step($1,$2,$3,$4) AS result',
              [customer, started.executionId, step.step_name, 'succeeded'],
            );
        }
        await callRuntime(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, started.executionId, 'completed', 1, 0, null],
        );
        await migrator.query(
          "UPDATE cc.users SET org_unit_path='/Schools/Smith' WHERE customer_id=$1 AND user_id='s2b7-prev-smith'",
          [customer],
        );

        // A schedule whose creator loses part of its collection scope still runs.
        const scheduleState = await one(
          'SELECT permission_version FROM cc.application_principals WHERE id=$1',
          [writer],
        );
        const created = await callRuntime(
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            writer,
            scheduleState.permission_version,
            customer,
            receipt.displayId,
            randomUUID(),
            'daily',
            null,
            null,
            null,
            null,
            null,
            '09:30',
            'America/New_York',
            '2026-12-01',
            null,
          ],
        );
        assert.equal(
          created.schedule.frequency,
          'daily',
          JSON.stringify(created),
        );
        const narrowed = await saveCollection(3, false);
        assert.ok(narrowed?.collection, JSON.stringify(narrowed));
        const scheduled = await callRuntime(
          'SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result',
          [
            customer,
            receipt.jobId,
            'schedule',
            `kestra-${randomUUID()}`,
            steps,
          ],
        );
        assert.equal(scheduled.failure, undefined, JSON.stringify(scheduled));
        assert.ok(scheduled.executionId, JSON.stringify(scheduled));
        const scheduledScreen = await runtime.query(
          'SELECT item_id,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
          [
            customer,
            scheduled.executionId,
            JSON.stringify([
              {
                id: 's2b7-prev-smith',
                entity: 'user',
                path: '/Schools/Smith',
                actions: ['users:write'],
              },
              {
                id: 's2b7-prev-student',
                entity: 'user',
                path: '/Schools/Smith/Students',
                actions: ['users:write'],
              },
            ]),
          ],
        );
        assert.deepEqual(
          scheduledScreen.rows.map((row) => [row.item_id, row.outside]),
          [
            ['s2b7-prev-smith', false],
            ['s2b7-prev-student', true],
          ],
        );
        await callRuntime(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, scheduled.executionId, 'failed', 0, 1, 'request-failed'],
        );
      },
    );

    await check(
      'S2B7 a value job with a null recorded path beside a known path stores a null target path list',
      async () => {
        const writerSession = await identityOf(writer, 'S2B7 Writer');
        const secondId = 's2b7-prev-smith-two';
        userIds.push(secondId);
        await migrator.query(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,archived,
            two_step_enrolled,custom_schemas,last_entity_sync,removed_at)
           VALUES($1,$2,$3,'/Schools/Smith','Smith Student Three',false,false,true,$4,clock_timestamp(),NULL)`,
          [
            customer,
            secondId,
            `${secondId}@example.org`,
            JSON.stringify({ StudentInfo: { Homeroom: 'B31' } }),
          ],
        );
        const tabId = randomUUID();
        select(writer, tabId, {
          additions: ['s2b7-prev-smith', secondId],
        });
        const answer = await request(
          'POST',
          '/attribute-previews',
          selectionBody(tabId),
          writerSession,
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const preview = userAttributePreviewSchema.parse(answer.body);
        assert.equal(preview.eligible, 2);
        await migrator.query(
          'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, secondId],
        );
        const confirmed = await request(
          'POST',
          `/attribute-previews/${preview.previewId}/confirm`,
          { manifestDigest: preview.manifestDigest, acknowledged: true },
          writerSession,
        );
        assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
        const receipt = userAttributeJobReceiptSchema.parse(confirmed.body);
        jobIds.push(receipt.jobId);
        const config = JSON.parse(
          await readFile(
            join(artifactDirectory, 'jobs', receipt.jobId, 'jobConfig.json'),
            'utf8',
          ),
        );
        // No stored row at confirm time: recorded has no entry for the second target, so the
        // whole path list is unknown while the first target still has a recorded path.
        assert.deepEqual(config.data.recorded, {
          's2b7-prev-smith': {
            orgUnitPath: '/Schools/Smith',
            name: 'Smith Student',
          },
        });
        assert.deepEqual(
          await one(
            'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [receipt.jobId],
          ),
          { target_org_unit_paths: null },
        );
      },
    );

    await withReadyConnection(migrator, () =>
      checkAccountActions({
        check,
        migrator,
        pool,
        database,
        customer,
        generation,
        artifactDirectory,
        createJobFileStore,
        engine,
        starts,
        jobIds,
        makePrincipal,
        makeRole,
        makeCollection,
        assign,
        recompute,
        identityOf,
        exchange,
        request,
        select,
        storedText,
      }),
    );
  } finally {
    await app.close();
    await pool.end();
    await migrator
      .query('DELETE FROM cc.job_publications WHERE job_id=ANY($1::uuid[])', [
        jobIds,
      ])
      .catch(() => undefined);
    await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [jobIds]).catch(
      () => undefined,
    );
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    for (const id of principals)
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
    for (const id of principals)
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
    await migrator
      .query(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
        [customer, userIds],
      )
      .catch(() => undefined);
    await migrator
      .query(
        'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
        [customer, schemaId],
      )
      .catch(() => undefined);
    if (!hadSyncState)
      await migrator
        .query('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
          customer,
        ])
        .catch(() => undefined);
    // The test always writes its own units, so it deletes them and restores the saved state.
    await migrator.query('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customer,
    ]);
    await migrator.query(
      'DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1',
      [customer],
    );
    if (orgUnitsBefore.length > 0)
      await migrator.query(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(orgUnitsBefore)],
      );
    if (hierarchyBefore)
      await migrator.query(
        `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,failure,failed_at)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [
          customer,
          hierarchyBefore.revision,
          hierarchyBefore.refreshed_at,
          hierarchyBefore.unit_count,
          hierarchyBefore.failure,
          hierarchyBefore.failed_at,
        ],
      );
    await rm(artifactDirectory, { recursive: true, force: true });
  }

  if (failures.length)
    throw new Error(
      `User attribute preview route checks failed: ${failures.join(' | ')}`,
    );
  return results;
}

/**
 * Run `work` with an active connection whose credential holds an envelope, and restore both. An
 * earlier suite can leave neither. No check opens the envelope.
 */
async function withReadyConnection(migrator, work) {
  const { active, credential, envelope } = (
    await migrator.query(
      `SELECT c.active,g.id AS credential,g.envelope FROM cc.google_connection c
        JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.singleton`,
    )
  ).rows[0];
  const set = async (state, value) => {
    await migrator.query(
      'UPDATE cc.google_connection SET active=$1 WHERE singleton',
      [state],
    );
    await migrator.query(
      'UPDATE cc.google_credentials SET envelope=$2::jsonb WHERE id=$1',
      [credential, value],
    );
  };
  try {
    await set(
      true,
      envelope ?? {
        format: 1,
        keyId: 'fixture-key',
        iv: '0123456789abcdef',
        tag: '0123456789abcdefghijkl',
        ciphertext: 'Zml4dHVyZQ',
      },
    );
    await work();
  } finally {
    await set(active, envelope);
  }
}

/**
 * Users S4-B4: the account actions through the routes, the SQL functions, and the preview and job
 * files. The chain checks run the job file of a real confirm through the production step frame
 * against a Google double, so no request leaves the process.
 */
async function checkAccountActions({
  check,
  migrator,
  pool,
  database,
  customer,
  generation,
  artifactDirectory,
  createJobFileStore,
  engine,
  starts,
  jobIds,
  makePrincipal,
  makeRole,
  makeCollection,
  assign,
  recompute,
  identityOf,
  exchange,
  request,
  select,
  storedText,
}) {
  const { Client } = require('pg');
  const [{ userCategoryJobId }, { JobStepFrame }, { userAccountJobTypes }] =
    await Promise.all([
      import('../../api/src/app/users/user-category-plans.ts'),
      import('../../worker/src/job-steps.ts'),
      import('../../worker/src/user-account-job-types.ts'),
    ]);
  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const [{ subject }] = await admin(
    `SELECT g.delegated_subject AS subject FROM cc.google_connection c
      JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.singleton`,
  );

  /** Each action: a user with an effect, a user without one, and the field that Google gets. */
  const open = {
    suspend: {
      effect: { suspended: false },
      none: { suspended: true },
      sent: { suspended: true },
    },
    reactivate: {
      effect: { suspended: true },
      none: { suspended: false },
      sent: { suspended: false },
    },
    'move-org-unit': {
      destination: '/B4/B',
      effect: { org_unit_path: '/B4/A' },
      none: { org_unit_path: '/B4/B' },
      sent: { orgUnitPath: '/B4/B' },
    },
    // Sign out has no field. Google gets its own request for each user.
    'sign-out': { effect: {} },
    'require-password-change': {
      effect: {},
      sent: { changePasswordAtNextLogin: true },
    },
  };
  const phraseOf = (action) => USER_ACCOUNT_CONFIRM_PHRASES[action] ?? null;

  const publisher = await makePrincipal('b4-publisher');
  const tree = [
    ['s2b7-prev-root', '/', null],
    ['b4-top', '/B4', 's2b7-prev-root'],
    ['b4-a', '/B4/A', 'b4-top'],
    ['b4-child', '/B4/A/Child', 'b4-a'],
    ['b4-b', '/B4/B', 'b4-top'],
    ['b4-c', '/B4/C', 'b4-top'],
  ];
  /** Publish the tree without some of its paths, as a directory sync does. */
  const publish = (...without) =>
    admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4)', [
      customer,
      generation,
      JSON.stringify(
        tree
          .filter(([, orgUnitPath]) => !without.includes(orgUnitPath))
          .map(([orgUnitId, orgUnitPath, parentOrgUnitId]) => ({
            orgUnitId,
            orgUnitPath,
            parentOrgUnitId,
            name: orgUnitId,
          })),
      ),
      publisher,
    ]);
  /** Replace the users of these checks. Each one is active and in A unless its row differs. */
  const setUsers = async (rows) => {
    await admin(
      "DELETE FROM cc.users WHERE customer_id=$1 AND user_id LIKE 'b4-%'",
      [customer],
    );
    for (const [userId, row] of Object.entries(rows))
      await admin(
        `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,
            archived,two_step_enrolled,last_entity_sync,aliases,is_admin,is_delegated_admin,removed_at)
          VALUES($1,$2,$3,$4,$5,$6,false,false,clock_timestamp(),$7::jsonb,$8,$9,$10)`,
        [
          customer,
          userId,
          row.primary_email ?? `${userId}@example.org`,
          row.org_unit_path ?? '/B4/A',
          `Name ${userId}`,
          row.suspended ?? false,
          JSON.stringify(row.aliases ?? []),
          row.is_admin ?? false,
          row.is_delegated_admin ?? false,
          row.removed_at ?? null,
        ],
      );
  };

  await publish();
  const role = {
    bulk: ['users:read', 'users:write', 'users:bulk-actions'],
    write: ['users:read', 'users:write'],
    bulkAlone: ['users:read', 'users:bulk-actions'],
    reset: ['users:read', 'users:reset-password'],
    read: ['users:read'],
    jobs: ['jobs:read'],
  };
  for (const [name, actions] of Object.entries(role))
    role[name] = await makeRole(`S4B4 ${name}`, actions);
  const units = {
    a: await makeCollection('S4B4 A', [['b4-a', true]]),
    aAlone: await makeCollection('S4B4 A alone', [['b4-a', false]]),
    b: await makeCollection('S4B4 B', [['b4-b', false]]),
    ab: await makeCollection('S4B4 A and B', [
      ['b4-a', true],
      ['b4-b', false],
    ]),
  };
  const person = {
    everyone: await makePrincipal('b4-everyone', [
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:reset-password',
    ]),
    full: await makePrincipal(
      'b4-full',
      (await admin('SELECT action FROM cc.application_actions')).map(
        ({ action }) => action,
      ),
    ),
    nobody: await makePrincipal('b4-nobody'),
  };
  for (const [name, ...assignments] of [
    ['mover', [role.bulk, units.ab]],
    ['onlyA', [role.bulk, units.a]],
    ['parent', [role.bulk, units.aAlone]],
    ['split', [role.write, units.a], [role.bulkAlone, units.b]],
    ['reader', [role.read, units.a]],
    ['resetter', [role.reset, units.a], [role.read, units.b]],
    ['jobsA', [role.jobs, units.a]],
    ['jobsAB', [role.jobs, units.ab]],
  ]) {
    person[name] = await makePrincipal(`b4-${name}`);
    for (const assignment of assignments)
      await assign(person[name], ...assignment);
    await recompute([person[name]]);
  }
  const sessionOf = (name) => identityOf(person[name], `S4B4 ${name}`);

  const chosen = (name, additions, state = {}) => {
    const tabId = randomUUID();
    select(person[name], tabId, { additions, ...state });
    return { gridId: 'users', tabId };
  };
  const bodyOf = (
    action,
    source,
    destination = open[action].destination ?? null,
  ) => ({ ...source, action, destination });
  const post = (session, ...body) =>
    request('POST', '/account-previews', bodyOf(...body), session);
  const prepared = async (session, ...body) => {
    const answer = await post(session, ...body);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return userAccountPreviewSchema.parse(answer.body);
  };
  const countsOf = (summary) => [
    summary.selected,
    summary.proposed,
    summary.excluded,
    summary.outside,
    summary.googleAdministrators,
  ];
  const reasonsOf = async (session, { previewId }) => {
    const { body } = await request(
      'GET',
      `/account-previews/${previewId}/targets?limit=1000`,
      undefined,
      session,
    );
    return userAccountTargetsPageSchema
      .parse(body)
      .targets.map((row) => [row.userId, row.reason]);
  };
  const confirm = (session, { previewId, digest }, typedPhrase = null) =>
    request(
      'POST',
      `/account-previews/${previewId}/confirm`,
      { digest, typedPhrase },
      session,
    );
  /** One accepted first confirm. */
  const confirmed = async (session, summary, typedPhrase) => {
    const answer = await confirm(session, summary, typedPhrase);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    const receipt = userAccountJobReceiptSchema.parse(answer.body);
    jobIds.push(receipt.jobId);
    return receipt;
  };
  const jobOf = async (jobId) =>
    (await admin('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]))[0];
  const jobFile = (jobId) =>
    readFile(join(artifactDirectory, 'jobs', jobId, 'jobConfig.json'), 'utf8');
  const startsOf = (jobId) =>
    starts.filter((start) => start.jobId === jobId).length;
  /** No job row, no job file, and no start. */
  const assertNoJob = async ({ previewId }, label) => {
    const jobId = userCategoryJobId(previewId);
    assert.equal(await jobOf(jobId), undefined, label);
    await assert.rejects(jobFile(jobId), { code: 'ENOENT' }, label);
    assert.equal(startsOf(jobId), 0, label);
  };
  /** A refused confirm, with its complete answer and without a job. */
  const refused = async (session, summary, phrase, status, body) => {
    assert.deepEqual(await confirm(session, summary, phrase), { status, body });
    await assertNoJob(summary, body.reason);
  };
  /** Move the expiry of one stored preview into the past. */
  const expire = async ({ previewId }) => {
    const path = join(artifactDirectory, 'previews', previewId, 'summary.json');
    const stored = JSON.parse(await readFile(path, 'utf8'));
    stored.preview.expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(path, JSON.stringify(stored));
    return stored.preview.expiresAt;
  };
  /** Let one Google user sign in to Campus Commander. */
  const giveAccount = async (userId) =>
    admin(
      "UPDATE cc.application_principals SET issuer='https://accounts.google.com',subject=$2 WHERE id=$1",
      [await makePrincipal(`b4-account-${userId}`), userId],
    );
  /** Run one stored job through the production frame. Each wait of the job flow moves its clock. */
  const runJob = async (jobId, directory) => {
    let waited = 0;
    const now = () => new Date(Date.now() + waited);
    const frameDatabase = {
      query: (text, values) => pool.query(text, values),
      transaction: (work) => database.transaction(work),
    };
    const [definition] = userAccountJobTypes({
      database: frameDatabase,
      credential: { open: () => ({ subject }) },
      writer: directory.writer,
      reader: directory.writer,
      cache: {
        increment: async () => undefined,
        publish: async () => undefined,
      },
      now,
    });
    const frame = new JobStepFrame({
      database: frameDatabase,
      store: await createJobFileStore({ location: artifactDirectory }),
      types: new Map([[definition.type, definition]]),
      now,
    });
    const correlationId = randomUUID();
    const call = (step, extra) =>
      frame.run(
        { step, customerId: customer, jobId, correlationId, ...extra },
        AbortSignal.timeout(10_000),
      );
    const { executionId } = await call('begin', {
      kestraExecutionId: `kestra-${randomUUID()}`,
    });
    await call('split', { executionId });
    await call('updateApiData', { executionId, batch: 0, attempt: 0 });
    for (let round = 0, done = false; !done; round += 1) {
      const answer = await call('verifyApiData', {
        executionId,
        round,
        attempt: 0,
      });
      waited += answer.waitSeconds * 1000;
      done = answer.done;
    }
    return await call('finalize', { executionId });
  };

  try {
    await check(
      'S4B4 leak: a user outside, a removed user, and an unknown ID give one 404 in the preview and in the action list',
      async () => {
        await setUsers({
          'b4-ada': {},
          'b4-cat': { org_unit_path: '/B4/C' },
          'b4-old': { removed_at: new Date().toISOString() },
        });
        for (const [name, hidden] of [
          ['onlyA', ['b4-cat', 'b4-old', 'b4-none']],
          ['everyone', ['b4-old', 'b4-none']],
        ]) {
          const session = await sessionOf(name);
          for (const ask of [
            ...Object.keys(open).map(
              (action) => (userId) =>
                exchange(
                  'POST',
                  '/account-previews',
                  {
                    userId,
                    action,
                    destination:
                      action === 'move-org-unit' ? '/B4/A/Child' : null,
                  },
                  session,
                ),
            ),
            (userId) =>
              exchange('GET', `/${userId}/account-actions`, undefined, session),
          ]) {
            // The same request for a user in the scope succeeds.
            const seen = await ask('b4-ada');
            assert.ok(seen.status < 300, seen.text);
            const answers = [];
            for (const userId of hidden) {
              const answer = await ask(userId);
              // Both headers differ between any two requests.
              delete answer.headers.date;
              delete answer.headers['x-correlation-id'];
              answers.push(answer);
            }
            assert.equal(answers[0].status, 404, answers[0].text);
            assert.equal(answers[0].text, '{"reason":"user-not-found"}');
            for (const answer of answers) assert.deepEqual(answer, answers[0]);
          }
        }
      },
    );

    await check(
      'S4B4 leak: a selection tells of its unseen users by count only',
      async () => {
        await setUsers({
          'b4-ada': {},
          'b4-ben': {},
          'b4-cat': { org_unit_path: '/B4/C' },
          'b4-old': { removed_at: new Date().toISOString() },
        });
        const session = await sessionOf('onlyA');
        const summary = await prepared(
          session,
          'suspend',
          chosen('onlyA', ['b4-ada', 'b4-ben', 'b4-cat', 'b4-old', 'b4-none']),
        );
        assert.deepEqual(countsOf(summary), [5, 2, 3, 3, 0]);
        const { jobId } = await confirmed(session, summary, 'SUSPEND');
        const read = async (path) => {
          const { status, text } = await exchange(
            'GET',
            `/account-previews/${summary.previewId}${path}`,
            undefined,
            session,
          );
          assert.equal(status, 200, text);
          return text;
        };
        const files = [
          await storedText(summary.previewId),
          await jobFile(jobId),
        ];
        for (const text of files) assert.match(text, /b4-ada.*b4-ben/s);
        for (const text of [
          ...files,
          JSON.stringify(summary),
          JSON.stringify(await jobOf(jobId)),
          await read(''),
          await read('/targets'),
          await read('/targets?view=proposed'),
          await read('/targets?view=excluded'),
        ])
          assert.doesNotMatch(text, /b4-cat|b4-old|b4-none|\/B4\/C/);
        // A filter holds the users of the read scope, and an exception never counts.
        const filter = {
          terms: [[{ field: 'status', operator: 'is', values: ['active'] }]],
        };
        assert.deepEqual(
          countsOf(
            await prepared(session, 'suspend', chosen('onlyA', [], filter)),
          ),
          [2, 2, 0, 0, 0],
        );
        const less = { ...filter, exceptions: ['b4-ben', 'b4-cat'] };
        assert.deepEqual(
          countsOf(
            await prepared(session, 'suspend', chosen('onlyA', [], less)),
          ),
          [1, 1, 0, 0, 0],
        );
        // Unseen users alone give a preview without a proposed user, and its confirm gives no job.
        const unseen = await prepared(
          session,
          'suspend',
          chosen('onlyA', ['b4-cat', 'b4-none']),
        );
        assert.deepEqual(countsOf(unseen), [2, 0, 2, 2, 0]);
        await refused(session, unseen, 'SUSPEND', 422, {
          reason: 'nothing-to-update',
        });
      },
    );

    await check(
      'S4B4 destination: the scope decides before the existence, and a parent without its descendants holds no child',
      async () => {
        await setUsers({ 'b4-ada': {} });
        for (const [name, paths] of [
          ['onlyA', ['/B4/C', '/B4/None']],
          ['parent', ['/B4/A/Child', '/B4/A/None']],
        ]) {
          const session = await sessionOf(name);
          for (const source of [{ userId: 'b4-ada' }, chosen(name, ['b4-ada'])])
            for (const orgUnitPath of paths)
              assert.deepEqual(
                await post(session, 'move-org-unit', source, orgUnitPath),
                {
                  status: 400,
                  body: { reason: 'destination-outside-scope', orgUnitPath },
                },
                `${name} ${orgUnitPath}`,
              );
        }
        const source = { userId: 'b4-ada' };
        await prepared(
          await sessionOf('parent'),
          'move-org-unit',
          source,
          '/B4/A',
        );
        const everyone = await sessionOf('everyone');
        const missing = {
          status: 409,
          body: { reason: 'destination-not-found' },
        };
        assert.deepEqual(
          await post(everyone, 'move-org-unit', source, '/B4/None'),
          missing,
        );
        // A removed unit keeps its row and is no destination.
        await publish('/B4/C');
        assert.deepEqual(
          await post(everyone, 'move-org-unit', source, '/B4/C'),
          missing,
        );
        await publish();
        await prepared(everyone, 'move-org-unit', source, '/B4/C');
      },
    );

    await check(
      'S4B4 protection: no open action proposes the connection account, by email, alias, or letter case',
      async () => {
        for (const name of ['everyone', 'mover'])
          for (const facts of [
            { primary_email: subject },
            { primary_email: subject.toUpperCase() },
            { aliases: ['other@example.org', subject] },
            { aliases: [subject.toUpperCase()] },
          ])
            for (const [action, { effect }] of Object.entries(open)) {
              const label = `${name} ${action} ${JSON.stringify(facts)}`;
              await setUsers({
                'b4-ada': effect,
                'b4-link': { ...effect, ...facts },
              });
              const session = await sessionOf(name);
              const one = await prepared(session, action, {
                userId: 'b4-link',
              });
              assert.deepEqual(countsOf(one), [1, 0, 1, 0, 0], label);
              const link = ['b4-link', 'connection-account'];
              assert.deepEqual(await reasonsOf(session, one), [link], label);
              const both = await prepared(
                session,
                action,
                chosen(name, ['b4-ada', 'b4-link']),
              );
              assert.deepEqual(countsOf(both), [2, 1, 1, 0, 0], label);
              assert.deepEqual(
                await reasonsOf(session, both),
                [['b4-ada', null], link],
                label,
              );
            }
      },
    );

    await check(
      'S4B4 scope: users:write decides for one user, and users:bulk-actions also decides for a selection',
      async () => {
        for (const [action, { effect }] of Object.entries(open)) {
          if (action === 'move-org-unit') continue;
          await setUsers({
            'b4-ada': effect,
            'b4-bob': { ...effect, org_unit_path: '/B4/B' },
          });
          const session = await sessionOf('split');
          for (const [userId, reason] of [
            ['b4-ada', null],
            ['b4-bob', 'outside-write-scope'],
          ])
            assert.deepEqual(
              await reasonsOf(
                session,
                await prepared(session, action, { userId }),
              ),
              [[userId, reason]],
              action,
            );
          const both = await prepared(
            session,
            action,
            chosen('split', ['b4-ada', 'b4-bob']),
          );
          assert.deepEqual(
            await reasonsOf(session, both),
            [
              ['b4-ada', 'outside-write-scope'],
              ['b4-bob', 'outside-write-scope'],
            ],
            action,
          );
          assert.deepEqual(countsOf(both), [2, 0, 2, 0, 0], action);
        }
      },
    );

    await check(
      'S4B4 move: a person who sees one of the two units does not see the job',
      async () => {
        await setUsers({ 'b4-ada': {} });
        const session = await sessionOf('mover');
        const { jobId } = await confirmed(
          session,
          await prepared(session, 'move-org-unit', { userId: 'b4-ada' }),
        );
        const job = await jobOf(jobId);
        assert.deepEqual(
          [job.type, job.action, job.target_org_unit_paths.toSorted()],
          ['userAccountAction', 'move-org-unit', ['/B4/A', '/B4/B']],
        );
        for (const [name, visible] of [
          ['mover', true],
          ['jobsAB', true],
          ['jobsA', false],
          ['onlyA', false],
        ]) {
          const [row] = await admin(
            `SELECT cc.job_visible(p.id,p.permission_version,$2,$3,$4::text[]) AS visible
              FROM cc.application_principals p WHERE p.id=$1`,
            [
              person[name],
              customer,
              job.requested_by,
              job.target_org_unit_paths,
            ],
          );
          assert.equal(row.visible, visible, name);
        }
      },
    );

    await check(
      'S4B4 move: a destination that leaves the scope or the tree after the preview stops the confirm',
      async () => {
        await setUsers({ 'b4-ada': {} });
        const source = { userId: 'b4-ada' };
        const prepare = async (name) =>
          prepared(await sessionOf(name), 'move-org-unit', source);
        const [left, removed, scoped] = [
          await prepare('mover'),
          await prepare('everyone'),
          await prepare('mover'),
        ];
        const setEntry = async (collection, unit, held) => {
          await admin(
            'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
            [collection, unit],
          );
          if (held)
            await admin(
              `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
                VALUES($1,$2,false,'/B4/B')`,
              [collection, unit],
            );
          await recompute([person.mover, person.jobsAB]);
        };
        const changed = { reason: 'scope-changed' };
        await setEntry(units.ab, 'b4-b', false);
        await refused(await sessionOf('mover'), left, null, 409, changed);
        assert.equal(
          (await post(await sessionOf('mover'), 'move-org-unit', source))
            .status,
          400,
        );
        await setEntry(units.ab, 'b4-b', true);
        await publish('/B4/B');
        await refused(await sessionOf('everyone'), removed, null, 409, {
          reason: 'destination-not-found',
        });
        await refused(await sessionOf('mover'), scoped, null, 409, changed);
        await publish();
        await prepare('mover');
      },
    );

    await check(
      'S4B4 confirm: two confirms at one time give one job and one start, and a repeat after the expiry gives its receipt',
      async () => {
        await setUsers({ 'b4-ada': {}, 'b4-ben': {} });
        const session = await sessionOf('mover');
        const source = chosen('mover', ['b4-ada', 'b4-ben']);
        const summary = await prepared(session, 'suspend', source);
        const late = await prepared(session, 'suspend', source);
        const before = starts.length;
        const answers = await Promise.all(
          [1, 2, 3].map(() => confirm(session, summary, 'SUSPEND')),
        );
        const { jobId } = userAccountJobReceiptSchema.parse(answers[0].body);
        jobIds.push(jobId);
        assert.deepEqual(
          answers.map(({ status }) => status).toSorted(),
          [200, 200, 201],
        );
        for (const { body } of answers) assert.deepEqual(body, answers[0].body);
        assert.equal(jobId, userCategoryJobId(summary.previewId));
        assert.equal(startsOf(jobId), 1);
        assert.equal(starts.length, before + 1);
        await expire(summary);
        assert.deepEqual(await confirm(session, summary, 'SUSPEND'), {
          status: 200,
          body: answers[0].body,
        });
        assert.equal(starts.length, before + 1);
        const expiresAt = await expire(late);
        await refused(session, late, 'SUSPEND', 410, {
          reason: 'preview-expired',
          expiresAt,
        });
        // The reads follow the same rule: the job keeps its expired preview open.
        for (const [{ previewId }, status] of [
          [summary, 200],
          [late, 410],
        ])
          for (const path of ['', '/targets'])
            assert.equal(
              (
                await request(
                  'GET',
                  `/account-previews/${previewId}${path}`,
                  undefined,
                  session,
                )
              ).status,
              status,
            );
      },
    );

    await check(
      'S4B4 confirm: a lost permission, a changed scope, a wrong phrase, and another digest leave no job',
      async () => {
        await setUsers({ 'b4-ada': {} });
        for (const lost of ['users:write', 'users:bulk-actions']) {
          const id = await makePrincipal(`b4-lost-${lost.slice(6)}`, [
            'users:read',
            'users:write',
            'users:bulk-actions',
          ]);
          person[lost] = id;
          const summary = await prepared(
            await sessionOf(lost),
            'suspend',
            chosen(lost, ['b4-ada']),
          );
          await admin(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [id, lost],
          );
          await admin(
            'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
            [id],
          );
          await refused(await sessionOf(lost), summary, 'SUSPEND', 403, {
            reason: 'forbidden',
          });
        }
        const session = await sessionOf('onlyA');
        const bulk = await prepared(
          session,
          'suspend',
          chosen('onlyA', ['b4-ada']),
        );
        const one = await prepared(session, 'suspend', { userId: 'b4-ada' });
        const mismatch = [422, { reason: 'phrase-mismatch' }];
        await refused(session, bulk, 'suspend', ...mismatch);
        await refused(session, bulk, null, ...mismatch);
        await refused(session, one, 'SUSPEND', ...mismatch);
        await refused(
          session,
          { ...bulk, digest: one.digest },
          'SUSPEND',
          409,
          {
            reason: 'preview-changed',
          },
        );
        await admin(
          'UPDATE cc.org_unit_collection_entries SET include_descendants=false WHERE collection_id=$1',
          [units.a],
        );
        await recompute([person.onlyA]);
        const changed = await sessionOf('onlyA');
        for (const summary of [bulk, one])
          await refused(
            changed,
            summary,
            summary === bulk ? 'SUSPEND' : null,
            409,
            {
              reason: 'scope-changed',
            },
          );
        await admin(
          'UPDATE cc.org_unit_collection_entries SET include_descendants=true WHERE collection_id=$1',
          [units.a],
        );
        await recompute([person.onlyA]);
      },
    );

    await check(
      'S4B4 confirm: a replaced credential stops a preview that proposes its account',
      async () => {
        await setUsers({ 'b4-ada': {} });
        const session = await sessionOf('onlyA');
        const source = { userId: 'b4-ada' };
        const summary = await prepared(session, 'suspend', source);
        const [{ credential_id: first }] = await admin(
          'SELECT credential_id FROM cc.google_connection WHERE singleton',
        );
        const next = randomUUID();
        const point = (id) =>
          admin(
            `UPDATE cc.google_connection c SET credential_id=g.id,generation=g.generation
              FROM cc.google_credentials g WHERE g.id=$1 AND c.singleton`,
            [id],
          );
        try {
          await admin(
            `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
              SELECT $1,(SELECT max(generation)+1 FROM cc.google_credentials),g.customer_id,g.envelope,
                g.client_id,'b4-ada@example.org' FROM cc.google_credentials g WHERE g.id=$2`,
            [next, first],
          );
          await point(next);
          await refused(session, summary, null, 409, {
            reason: 'connection-changed',
          });
          // The user is the connection account now, so a new preview excludes the user.
          const later = await prepared(session, 'suspend', source);
          assert.deepEqual(await reasonsOf(session, later), [
            ['b4-ada', 'connection-account'],
          ]);
        } finally {
          await point(first);
          await admin('DELETE FROM cc.google_credentials WHERE id=$1', [next]);
        }
        // Nothing else stopped the confirm: it succeeds with the first credential.
        await confirmed(session, summary);
      },
    );

    await check(
      'S4B4 confirm: a raised permission version stops an earlier preview, although each right stays',
      async () => {
        await setUsers({ 'b4-ada': {} });
        const source = { userId: 'b4-ada' };
        const summary = await prepared(
          await sessionOf('onlyA'),
          'suspend',
          source,
        );
        await admin(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [person.onlyA],
        );
        const session = await sessionOf('onlyA');
        await refused(session, summary, null, 403, { reason: 'forbidden' });
        // The rights stay, so a new preview and its confirm succeed in the same session.
        await confirmed(session, await prepared(session, 'suspend', source));
      },
    );

    await check(
      'S4B4 confirm: a fault of the finish call rolls the job back, and the next confirm creates it',
      async () => {
        await setUsers({ 'b4-ada': {} });
        const session = await sessionOf('onlyA');
        const summary = await prepared(session, 'suspend', {
          userId: 'b4-ada',
        });
        const { transaction } = database;
        database.transaction = (run, options) =>
          transaction.call(
            database,
            (client) =>
              run({
                query: async (text, values) => {
                  if (String(text).includes('cc.finish_user_account_confirm'))
                    throw new Error('The connection is lost.');
                  return await client.query(text, values);
                },
              }),
            options,
          );
        try {
          await refused(session, summary, null, 503, {
            reason: 'user-preview-unavailable',
          });
        } finally {
          delete database.transaction;
        }
        const { jobId } = await confirmed(session, summary);
        assert.equal(startsOf(jobId), 1);
      },
    );

    for (const [action, { effect, none, sent }] of Object.entries(open))
      await check(
        `S4B4 chain: the job file of a real ${action} confirm sends one request for each proposed user`,
        async () => {
          await setUsers({
            'b4-ada': effect,
            'b4-ben': { ...effect, is_admin: true },
            'b4-link': { ...effect, primary_email: subject },
            'b4-cat': { ...effect, org_unit_path: '/B4/C' },
            ...(none ? { 'b4-dan': none } : {}),
          });
          const ids = ['b4-ada', 'b4-ben', 'b4-link', 'b4-cat', 'b4-dan'];
          const session = await sessionOf('mover');
          const { jobId } = await confirmed(
            session,
            await prepared(
              session,
              action,
              chosen('mover', [...ids, 'b4-ada']),
            ),
            phraseOf(action),
          );
          const directory = accountDirectory(batchDouble, ids, {
            orgUnitPath: '/B4/A',
          });
          for (const user of directory.users.values())
            user.suspended = action === 'reactivate';
          assert.equal((await runJob(jobId, directory)).status, 'completed');
          const proposed = ['b4-ada', 'b4-ben'];
          assert.deepEqual(
            directory
              .patches()
              .map(({ key, body }) => [key, body])
              .toSorted(),
            sent ? proposed.map((userId) => [userId, sent]) : [],
          );
          assert.deepEqual(
            directory.signOuts().toSorted(),
            sent ? [] : proposed,
          );
        },
      );

    await check(
      'S4G1 sign-out: null values, a counted administrator, the exact phrase of a selection, and 400 for a password reset',
      async () => {
        await setUsers({
          'b4-ada': {},
          'b4-ben': { is_delegated_admin: true },
        });
        const session = await sessionOf('mover');
        const one = { userId: 'b4-ben' };
        const selection = chosen('mover', ['b4-ada', 'b4-ben']);
        const summaries = [];
        for (const [source, counts] of [
          [one, [1, 1, 0, 0, 1]],
          [selection, [2, 2, 0, 0, 1]],
        ]) {
          const summary = await prepared(session, 'sign-out', source);
          assert.deepEqual(countsOf(summary), counts);
          const { body } = await request(
            'GET',
            `/account-previews/${summary.previewId}/targets`,
            undefined,
            session,
          );
          for (const row of userAccountTargetsPageSchema.parse(body).targets)
            assert.deepEqual(
              [row.googleRole, row.currentValue, row.newValue, row.reason],
              [row.userId === 'b4-ben' ? 'delegated' : null, null, null, null],
              row.userId,
            );
          summaries.push(summary);
          const reset = { ...source, action: 'reset-password' };
          const refusal = await request(
            'POST',
            '/account-previews',
            { ...reset, destination: null },
            session,
          );
          assert.equal(refusal.status, 400, JSON.stringify(refusal.body));
        }
        const mismatch = [422, { reason: 'phrase-mismatch' }];
        const [single, several] = summaries;
        for (const phrase of [null, '', 'SUSPEND', 'sign out', 'SIGN  OUT'])
          await refused(session, several, phrase, ...mismatch);
        await refused(session, single, 'SIGN OUT', ...mismatch);
        await confirmed(session, several, 'SIGN OUT');
        await confirmed(session, single);
      },
    );

    await check(
      'S4B4 picker: a person without a device permission reads the units of users:read, and an empty tree starts one refresh',
      async () => {
        const session = await sessionOf('split');
        const [{ coverage }] = await admin(
          'SELECT cc.asset_coverage($1,$2,$3) AS coverage',
          [person.split, session.identity.permissionVersion, 'devices:read'],
        );
        assert.equal(coverage, null);
        const read = async () => {
          const { status, body } = await request(
            'GET',
            '/account-org-units',
            undefined,
            session,
          );
          assert.equal(status, 200, JSON.stringify(body));
          const answer = deviceOrgUnitTreeSchema.parse(body);
          assert.equal(answer.state, 'granted', JSON.stringify(body));
          return answer.orgUnits.map((unit) => [
            unit.orgUnitPath,
            unit.writable,
          ]);
        };
        // The bulk role reads B and does not write it. C is outside both collections.
        const shown = [
          ['/B4/A', true],
          ['/B4/A/Child', true],
          ['/B4/B', false],
        ];
        const before = starts.length;
        assert.deepEqual(await read(), shown);
        assert.equal(starts.length, before);
        await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customer,
        ]);
        engine.run = async ({ jobId }) => {
          jobIds.push(jobId);
          const call = async (name, ...values) =>
            (
              await pool.query(
                `SELECT cc.${name}(${values.map((_, at) => `$${at + 1}`)}) AS result`,
                values,
              )
            ).rows[0].result;
          const steps = [
            'listFromApi',
            'aggregateDataset',
            'updateEntityCacheAggregate',
          ];
          const { executionId } = await call(
            'begin_job_execution',
            ...[customer, jobId, 'start', `kestra-${randomUUID()}`, steps],
          );
          await publish();
          for (const step of steps) {
            const at = [customer, executionId, step];
            await call('start_job_execution_step', ...at, null);
            await call('finish_job_execution_step', ...at, 'succeeded');
          }
          await call(
            'finalize_job_execution',
            ...[customer, executionId, 'completed', 6, 0, null],
          );
        };
        try {
          assert.deepEqual(await read(), shown);
        } finally {
          engine.run = async () => undefined;
        }
        assert.equal(starts.length, before + 1);
        const job = await jobOf(starts.at(-1).jobId);
        assert.deepEqual(
          [job.type, job.requested_by],
          ['orgUnitSync', person.split],
        );
        assert.equal(
          (
            await request(
              'GET',
              '/account-org-units',
              undefined,
              await sessionOf('reader'),
            )
          ).status,
          403,
        );
      },
    );

    await check(
      'S4B4 actions: the list follows the two scopes, the three refusals in their order, and the one exception',
      async () => {
        await setUsers({
          'b4-ada': {},
          'b4-bob': { org_unit_path: '/B4/B' },
          'b4-link': { primary_email: subject, is_admin: true },
          'b4-idle': { aliases: [subject.toUpperCase()], suspended: true },
          'b4-super': { is_admin: true, suspended: true },
          'b4-deleg': { is_delegated_admin: true },
          'b4-staff': {},
        });
        for (const userId of ['b4-link', 'b4-deleg', 'b4-staff'])
          await giveAccount(userId);
        const list = async (name, userId) => {
          const { status, body } = await request(
            'GET',
            `/${userId}/account-actions`,
            undefined,
            await sessionOf(name),
          );
          assert.equal(status, 200, JSON.stringify(body));
          return userAccountActionsSchema
            .parse(body)
            .actions.map((entry) => [entry.action, entry.refusal]);
        };
        /** The entries of a person who holds both permissions over the user. */
        const entries = (first, refusal, reset) => [
          [first, refusal],
          ['move-org-unit', refusal],
          ['sign-out', refusal],
          ['require-password-change', refusal],
          ['reset-password', reset],
        ];
        const connection = ['connection-account', 'connection-account'];
        for (const name of ['everyone', 'full'])
          for (const [userId, expected] of Object.entries({
            'b4-ada': entries('suspend', null, null),
            'b4-link': entries('suspend', ...connection),
            'b4-idle': entries('reactivate', ...connection),
            'b4-super': entries('reactivate', null, 'google-administrator'),
            'b4-deleg': entries('suspend', null, 'google-administrator'),
            'b4-staff': entries(
              'suspend',
              null,
              name === 'full' ? null : 'campus-commander-account',
            ),
          }))
            assert.deepEqual(
              await list(name, userId),
              expected,
              `${name} ${userId}`,
            );
        const [reset, ...write] = entries('suspend', null, null).toReversed();
        for (const [name, userId, expected] of [
          ['split', 'b4-ada', write.toReversed()],
          ['split', 'b4-bob', []],
          ['resetter', 'b4-ada', [reset]],
          ['resetter', 'b4-bob', []],
          ['reader', 'b4-ada', []],
        ])
          assert.deepEqual(
            await list(name, userId),
            expected,
            `${name} ${userId}`,
          );
        assert.equal(
          (
            await request(
              'GET',
              '/b4-ada/account-actions',
              undefined,
              await sessionOf('nobody'),
            )
          ).status,
          403,
        );
      },
    );
  } finally {
    await setUsers({});
    // The audit index refuses every delete, so a replica session removes the rows of the chain.
    const {
      host,
      port,
      database: name,
      password,
    } = migrator.connectionParameters;
    const superuser = new Client({
      host,
      port,
      user: 'postgres',
      database: name,
      password,
    });
    await superuser.connect();
    try {
      await superuser.query('BEGIN');
      await superuser.query('SET LOCAL session_replication_role=replica');
      await superuser.query(
        'DELETE FROM cc.entity_job_index WHERE job_id=ANY($1::uuid[])',
        [jobIds],
      );
      await superuser.query('COMMIT');
    } finally {
      await superuser.end();
    }
  }
}
