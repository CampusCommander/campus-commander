import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  userAttributeJobReceiptSchema,
  userAttributePreviewSchema,
  userAttributeTargetsPageSchema,
} from '../../libs/application-contracts/src/lib/users.ts';
import { clearJobs } from './job-cleanup.mjs';
import { clearAccessRows } from './access-cleanup.mjs';

const require = createRequire(import.meta.url);

/**
 * S2-B7: the database-backed HTTP regressions of the user attribute preview routes. The
 * controller, service, SQL gates, preview files, and the job config write are real. Only the
 * session guard and the cache selection store are controlled here. No check calls Google.
 */
export async function qualifyUserAttributePreviewRoutes({
  runtime,
  migrator,
  issuer,
}) {
  const { Module, ForbiddenException } = require('@nestjs/common');
  const { Test } = require('@nestjs/testing');
  const [
    { UsersController },
    { UsersService },
    { ApplicationExceptionFilter, securityHeaders },
    { AuthGuard },
    { UserPreviewFiles },
    { JobStart },
    { createJobFileStore },
  ] = await Promise.all([
    import('../../api/src/app/users/users.controller.ts'),
    import('../../api/src/app/users/users.service.ts'),
    import('../../api/src/app/security.ts'),
    import('../../api/src/app/auth/auth.guard.ts'),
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
    kind: 'district',
    customerId: customer,
  });
  const schemaOnly = await makePrincipal(
    'schema-only',
    ['users:schema-manage'],
    {
      kind: 'district',
      customerId: customer,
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
  const database = {
    connection: runtime,
    async transaction(run) {
      await runtime.query('BEGIN');
      try {
        const value = await run(runtime);
        await runtime.query('COMMIT');
        return value;
      } catch (error) {
        await runtime.query('ROLLBACK');
        throw error;
      }
    },
  };
  const starts = [];
  const jobStart = new JobStart({
    database,
    orchestration: {
      async startJobExecution(input) {
        starts.push(input);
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
  const cache = {
    async get(key) {
      if (typeof key === 'string' && key.startsWith('cc:user-selection:')) {
        const [, , actorId, gridId, tabId] = key.split(':');
        const state = selections.get(`${actorId}|${gridId}|${tabId}`);
        return state ? JSON.stringify(state) : null;
      }
      return null;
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
  let activeSession = null;
  const moduleRef = await Test.createTestingModule({
    imports: [UserPreviewHttpModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = activeSession;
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
  const request = async (method, path, body, session) => {
    activeSession = session;
    try {
      const response = await fetch(`${origin}/api/users${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed };
    } finally {
      activeSession = null;
    }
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
  } finally {
    await app.close();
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
