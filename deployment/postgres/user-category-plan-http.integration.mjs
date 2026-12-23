import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  userAttributeCategoryJobReceiptSchema,
  userAttributeCategoryPlanSchema,
} from '../../libs/application-contracts/src/lib/users.ts';
import { clearJobs } from './job-cleanup.mjs';
import { clearAccessRows } from './access-cleanup.mjs';

const require = createRequire(import.meta.url);

/**
 * Slice 8a: the database-backed HTTP regressions of the category plan routes. Plans are files
 * under the artifacts location, and confirm creates one typed userSchemaChange job and writes its
 * jobConfig through the production JobStart. Session authentication and the route authorization
 * service are controlled here; the controller, service, SQL, file store, and job config write are
 * real. No check calls Google.
 */
export async function qualifyUserCategoryPlanHttp({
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
    { userCategoryJobId },
    { JobStart },
    { createJobFileStore },
  ] = await Promise.all([
    import('../../api/src/app/users/users.controller.ts'),
    import('../../api/src/app/users/users.service.ts'),
    import('../../api/src/app/security.ts'),
    import('../../api/src/app/auth/auth.guard.ts'),
    import('../../api/src/app/users/user-preview-files.ts'),
    import('../../api/src/app/users/user-category-plans.ts'),
    import('../../api/src/app/jobs/job-start.ts'),
    import('../../libs/job-files/src/index.ts'),
  ]);

  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const actor = randomUUID();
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

  await migrator.query(
    'INSERT INTO cc.application_principals(id,issuer,subject,display_name,permission_version,enabled) VALUES($1,$2,$3,$4,$5,$6)',
    [actor, issuer, `k15-http-${actor}`, 'K15 HTTP', 1, true],
  );
  await migrator.query(
    'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
    [
      actor,
      'users:schema-manage',
      JSON.stringify({ kind: 'district', customerId: customer }),
    ],
  );
  const scopedActor = randomUUID();
  const scopedRole = randomUUID();
  const scopedCollection = randomUUID();
  const scopedAssignment = randomUUID();
  const accessIds = {
    principals: [scopedActor],
    roles: [scopedRole],
    collections: [scopedCollection],
    assignments: [scopedAssignment],
  };
  await migrator.query(
    'INSERT INTO cc.application_principals(id,issuer,subject,display_name,permission_version,enabled) VALUES($1,$2,$3,$4,$5,$6)',
    [
      scopedActor,
      issuer,
      `k15-scoped-${scopedActor}`,
      'K15 Scoped Schema Manager',
      1,
      true,
    ],
  );
  await migrator.query(
    'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
    [scopedRole, 'K15 scoped schema manager'],
  );
  await migrator.query(
    'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
    [scopedRole, 'users:schema-manage'],
  );
  await migrator.query(
    `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name,revision,changed_at,changed_by)
     VALUES($1,$2,'K15 scoped schema management',1,clock_timestamp(),$3)`,
    [scopedCollection, customer, scopedActor],
  );
  await migrator.query(
    'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
    [scopedAssignment, scopedActor, scopedRole, scopedCollection],
  );
  await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
    [scopedActor],
  ]);

  const counts = async () =>
    one(
      `SELECT count(*)::integer AS categories,
        COALESCE(sum(jsonb_array_length(fields)),0)::integer AS attributes
       FROM cc.user_attribute_categories WHERE customer_id=$1`,
      [customer],
    );
  const field = (index, name, overrides = {}) => ({
    fieldId: `fld-http-${index}`,
    fieldName: name,
    displayName: name,
    fieldType: 'STRING',
    multiValued: false,
    indexed: true,
    readAccessType: 'ADMINS_AND_SELF',
    numericIndexingSpec: null,
    holders: 0,
    ...overrides,
  });
  /** One draft field: the editor sends no holder count. */
  const draft = (index, name) => ({
    fieldId: `fld-http-${index}`,
    fieldName: name,
    displayName: name,
    fieldType: 'STRING',
    multiValued: false,
    indexed: true,
    readAccessType: 'ADMINS_AND_SELF',
    numericIndexingSpec: null,
  });
  const seed = async (schemaId, schemaName, displayName, etag, fields) => {
    await migrator.query(
      `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
        etag,fields,read_at)
       VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())`,
      [
        customer,
        schemaId,
        schemaName,
        displayName,
        etag,
        JSON.stringify(fields),
      ],
    );
  };
  const removeSeed = (schemaIds) =>
    migrator.query(
      `DELETE FROM cc.user_attribute_categories
       WHERE customer_id=$1 AND schema_id=ANY($2::text[])`,
      [customer, schemaIds],
    );

  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-cat-http-'));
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
    workflows: new Map([['userSchemaChange', 'job_execution']]),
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
  const cache = {
    async get() {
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
      const answer = await migrator.query(
        'SELECT cc.asset_coverage($1,$2,$3) AS coverage',
        [session.identity.id, session.identity.permissionVersion, action],
      );
      const coverage = answer.rows[0]?.coverage;
      if (coverage !== 'all' && coverage !== 'scoped')
        throw new ForbiddenException({ reason: 'forbidden' });
      return coverage;
    },
  };
  let sessionActor = actor;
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
  class UserCategoryPlanHttpModule {}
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
  })(UserCategoryPlanHttpModule);
  const moduleRef = await Test.createTestingModule({
    imports: [UserCategoryPlanHttpModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          identity: {
            id: sessionActor,
            displayName:
              sessionActor === scopedActor ? 'K15 Scoped' : 'K15 HTTP',
            permissions: [],
            permissionVersion: 1,
            grants: [],
            preferences: {},
          },
          expiresAt: '2027-01-01T00:00:00.000Z',
          csrfToken: 'a'.repeat(64),
        };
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
  const request = async (method, suffix, body, who = actor) => {
    sessionActor = who;
    try {
      const response = await fetch(
        `${origin}/api/users/attribute-categories/plans${suffix}`,
        {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }),
        },
      );
      return { status: response.status, body: await response.json() };
    } finally {
      sessionActor = actor;
    }
  };
  const planJobs = (planId) =>
    all(
      `SELECT j.* FROM cc.jobs j WHERE j.job_id=$1 AND j.type='userSchemaChange'`,
      [userCategoryJobId(planId)],
    );
  const jobCount = async (planId) => (await planJobs(planId)).length;
  const jobConfigOf = async (jobId) =>
    JSON.parse(
      await readFile(
        join(artifactDirectory, 'jobs', jobId, 'jobConfig.json'),
        'utf8',
      ),
    );
  const summaryPath = (planId) =>
    join(artifactDirectory, 'previews', planId, 'summary.json');

  const schemaId = 'schema=StudentInfo';
  const etag = '"etag-1"';
  try {
    await seed(schemaId, 'StudentInfo', 'Student info', etag, [
      field(1, 'First'),
      field(2, 'Second'),
      field(3, 'Third'),
    ]);

    await check(
      'K15 a delete plan answers a valid after-save plan from POST and GET, and stores one plan file',
      async () => {
        const before = await counts();
        const answer = await request('POST', '', {
          kind: 'delete-category',
          schemaId,
          baseEtag: etag,
        });
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const plan = userAttributeCategoryPlanSchema.parse(answer.body);
        assert.deepEqual(plan.limits, {
          categories: before.categories - 1,
          categoryLimit: 100,
          attributes: before.attributes - 3,
          attributeLimit: 100,
        });
        const summary = JSON.parse(
          await readFile(summaryPath(plan.planId), 'utf8'),
        );
        assert.equal(summary.planId, plan.planId);
        assert.equal(summary.createdBy, actor);
        assert.equal(summary.permissionVersion, 1);
        assert.equal(summary.customerId, customer);
        assert.equal(summary.generation, connection.generation);
        assert.equal(summary.kind, 'delete-category');
        assert.equal(summary.displayName, 'Student info');
        assert.equal(summary.phrase, 'Student info');
        assert.equal(summary.digest, plan.digest);
        assert.equal(await jobCount(plan.planId), 0);
        const read = await request('GET', `/${plan.planId}`);
        assert.equal(read.status, 200, JSON.stringify(read.body));
        assert.equal(
          userAttributeCategoryPlanSchema.parse(read.body).planId,
          plan.planId,
        );
        assert.deepEqual(read.body.limits, plan.limits);
      },
    );

    await check(
      'K15 a first confirmation refuses an edit or delete whose cached etag moved, writing no job or file',
      async () => {
        const edit = await request('POST', '', {
          kind: 'edit-category',
          schemaId,
          baseEtag: etag,
          draft: {
            displayName: 'Student details',
            fields: [draft(1, 'First'), draft(2, 'Second'), draft(3, 'Third')],
          },
        });
        assert.equal(edit.status, 201, JSON.stringify(edit.body));
        const deletion = await request('POST', '', {
          kind: 'delete-category',
          schemaId,
          baseEtag: etag,
        });
        assert.equal(deletion.status, 201, JSON.stringify(deletion.body));
        await migrator.query(
          `UPDATE cc.user_attribute_categories SET etag='"etag-2"'
           WHERE customer_id=$1 AND schema_id=$2`,
          [customer, schemaId],
        );
        const startsBefore = starts.length;
        for (const plan of [edit.body, deletion.body]) {
          const answer = await request('POST', `/${plan.planId}/confirm`, {
            digest: plan.digest,
            acknowledged: true,
            ...(plan.phrase === null ? {} : { typedPhrase: plan.phrase }),
          });
          assert.equal(answer.status, 412, JSON.stringify(answer.body));
          assert.deepEqual(answer.body, { reason: 'category-changed' });
          assert.equal(await jobCount(plan.planId), 0);
          await assert.rejects(() =>
            readFile(
              join(
                artifactDirectory,
                'jobs',
                userCategoryJobId(plan.planId),
                'jobConfig.json',
              ),
            ),
          );
        }
        assert.equal(starts.length, startsBefore);
        await migrator.query(
          `UPDATE cc.user_attribute_categories SET etag=$3
           WHERE customer_id=$1 AND schema_id=$2`,
          [customer, schemaId, etag],
        );
      },
    );

    await check(
      'K15 a first confirmation refuses a vanished category',
      async () => {
        const deletion = await request('POST', '', {
          kind: 'delete-category',
          schemaId,
          baseEtag: etag,
        });
        assert.equal(deletion.status, 201, JSON.stringify(deletion.body));
        await removeSeed([schemaId]);
        const answer = await request(
          'POST',
          `/${deletion.body.planId}/confirm`,
          {
            digest: deletion.body.digest,
            acknowledged: true,
            typedPhrase: deletion.body.phrase,
          },
        );
        assert.equal(answer.status, 412, JSON.stringify(answer.body));
        assert.deepEqual(answer.body, { reason: 'category-changed' });
        assert.equal(await jobCount(deletion.body.planId), 0);
        await seed(schemaId, 'StudentInfo', 'Student info', etag, [
          field(1, 'First'),
          field(2, 'Second'),
          field(3, 'Third'),
        ]);
      },
    );

    await check(
      'K15 a confirmation creates one typed CAT job with its jobConfig, and a repeated confirmation answers its receipt after the cached etag moved',
      async () => {
        const deletion = await request('POST', '', {
          kind: 'delete-category',
          schemaId,
          baseEtag: etag,
        });
        assert.equal(deletion.status, 201, JSON.stringify(deletion.body));
        const plan = userAttributeCategoryPlanSchema.parse(deletion.body);
        const startsBefore = starts.length;
        const first = await request(
          'POST',
          `/${deletion.body.planId}/confirm`,
          {
            digest: deletion.body.digest,
            acknowledged: true,
            typedPhrase: deletion.body.phrase,
          },
        );
        assert.equal(first.status, 201, JSON.stringify(first.body));
        const receipt = userAttributeCategoryJobReceiptSchema.parse(first.body);
        assert.equal(receipt.displayId, first.body.displayId);
        assert.match(receipt.displayId, /^CAT-\d+$/);
        const jobs = await planJobs(deletion.body.planId);
        assert.equal(jobs.length, 1);
        const row = jobs[0];
        assert.equal(row.job_id, receipt.jobId);
        assert.equal(row.job_id, userCategoryJobId(deletion.body.planId));
        assert.equal(row.type, 'userSchemaChange');
        assert.equal(row.kind, 'user-schema-change');
        assert.equal(row.entity_type, 'user');
        assert.equal(row.status, 'accepted');
        assert.equal(row.action, 'delete-category');
        assert.equal(row.requested_by, actor);
        assert.equal(row.customer_id, customer);
        assert.equal(row.target_count, 1);
        assert.equal(row.target_org_unit_paths, null);
        assert.equal(row.scope_name, 'Student info');
        assert.equal(row.workflow, 'job_execution');
        const config = await jobConfigOf(receipt.jobId);
        assert.equal(config.jobId, receipt.jobId);
        assert.equal(config.customerId, customer);
        assert.equal(config.createdBy, actor);
        assert.equal(config.options.action, 'delete-category');
        assert.equal(config.options.schemaId, schemaId);
        assert.equal(config.options.displayName, 'Student info');
        assert.equal(starts.length, startsBefore + 1);
        const start = starts.at(-1);
        assert.equal(start.customerId, customer);
        assert.equal(start.jobId, receipt.jobId);
        assert.equal(start.workflow, 'job_execution');
        assert.match(String(start.correlationId), /^[0-9a-f-]{36}$/);
        assert.equal(Number.isInteger(start.batchConcurrency), true);
        assert.equal(plan.phrase, 'Student info');
        await migrator.query(
          `UPDATE cc.user_attribute_categories SET etag='"etag-3"'
           WHERE customer_id=$1 AND schema_id=$2`,
          [customer, schemaId],
        );
        const replay = await request(
          'POST',
          `/${deletion.body.planId}/confirm`,
          {
            digest: deletion.body.digest,
            acknowledged: true,
            typedPhrase: deletion.body.phrase,
          },
        );
        assert.equal(replay.status, 200, JSON.stringify(replay.body));
        assert.deepEqual(replay.body, first.body);
        assert.equal(await jobCount(deletion.body.planId), 1);
        assert.equal(starts.length, startsBefore + 1);
        await migrator.query(
          `UPDATE cc.user_attribute_categories SET etag=$3
           WHERE customer_id=$1 AND schema_id=$2`,
          [customer, schemaId, etag],
        );
      },
    );

    await check(
      'K15 a padded category label passes the trimmed confirmation for each whitespace class and refuses a wrong case',
      async () => {
        const pads = ['  ', '\u00a0', '\u000b', '\u2003', '\ufeff'];
        for (const [index, pad] of pads.entries()) {
          const label = `${pad}Student info${pad}`;
          const etag = `"etag-padded-${index}"`;
          await migrator.query(
            `UPDATE cc.user_attribute_categories SET display_name=$3,etag=$4
             WHERE customer_id=$1 AND schema_id=$2`,
            [customer, schemaId, label, etag],
          );
          const deletion = await request('POST', '', {
            kind: 'delete-category',
            schemaId,
            baseEtag: etag,
          });
          assert.equal(deletion.status, 201, JSON.stringify(deletion.body));
          assert.equal(deletion.body.phrase, label);
          assert.equal(deletion.body.displayName, label);
          const confirmed = await request(
            'POST',
            `/${deletion.body.planId}/confirm`,
            {
              digest: deletion.body.digest,
              acknowledged: true,
              typedPhrase: 'Student info',
            },
          );
          assert.equal(
            confirmed.status,
            201,
            `${JSON.stringify(pad)} ${JSON.stringify(confirmed.body)}`,
          );
          assert.equal(confirmed.body.action, 'delete-category');
          assert.equal(await jobCount(deletion.body.planId), 1);
          const second = await request('POST', '', {
            kind: 'delete-category',
            schemaId,
            baseEtag: etag,
          });
          assert.equal(second.status, 201, JSON.stringify(second.body));
          const refused = await request(
            'POST',
            `/${second.body.planId}/confirm`,
            {
              digest: second.body.digest,
              acknowledged: true,
              typedPhrase: 'student info',
            },
          );
          assert.equal(
            refused.status,
            422,
            `${JSON.stringify(pad)} ${JSON.stringify(refused.body)}`,
          );
          assert.deepEqual(refused.body, { reason: 'phrase-mismatch' });
          assert.equal(await jobCount(second.body.planId), 0);
        }
      },
    );
    await check(
      'S2B7 a scoped schema manager creates, edits, and deletes a category, and a category named /Schools/Smith keeps target_org_unit_paths NULL before and after its run',
      async () => {
        const callRuntime = (text, values = []) =>
          runtime.query(text, values).then((rows) => rows.rows[0]?.result);
        const runJob = async (jobId) => {
          const executionId = (
            await callRuntime(
              'SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result',
              [
                customer,
                jobId,
                'start',
                `kestra-${randomUUID()}`,
                ['updateApiData', 'verifyApiData', 'updateEntityCache'],
              ],
            )
          ).executionId;
          assert.ok(executionId, 'the execution starts');
          const steps = (
            await runtime.query(
              'SELECT step_name,status FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY step_name',
              [executionId],
            )
          ).rows;
          for (const step of steps) {
            if (step.status === 'pending')
              await callRuntime(
                'SELECT cc.start_job_execution_step($1,$2,$3,$4) AS result',
                [customer, executionId, step.step_name, null],
              );
            if (step.status === 'pending' || step.status === 'running')
              await callRuntime(
                'SELECT cc.finish_job_execution_step($1,$2,$3,$4) AS result',
                [customer, executionId, step.step_name, 'succeeded'],
              );
          }
          const finalized = await callRuntime(
            'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
            [customer, executionId, 'completed', 1, 0, null],
          );
          assert.equal(finalized.outcome, 'done', JSON.stringify(finalized));
          const row = await one(
            'SELECT status,scope_name,target_org_unit_paths,action FROM cc.jobs WHERE job_id=$1',
            [jobId],
          );
          assert.equal(row.target_org_unit_paths, null);
          assert.equal(row.scope_name, '/Schools/Smith');
          return row;
        };
        const newDraft = (name) => ({
          fieldId: null,
          fieldName: name,
          displayName: name,
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
        });

        // Create, as the scoped schema manager.
        const createdPlan = await request(
          'POST',
          '',
          {
            kind: 'create-category',
            draft: {
              schemaName: 'PathName',
              displayName: '/Schools/Smith',
              fields: [newDraft('Note')],
            },
          },
          scopedActor,
        );
        assert.equal(createdPlan.status, 201, JSON.stringify(createdPlan.body));
        const createPlanAnswer = userAttributeCategoryPlanSchema.parse(
          createdPlan.body,
        );
        assert.equal(createPlanAnswer.displayName, '/Schools/Smith');
        const createRead = await request(
          'GET',
          `/${createPlanAnswer.planId}`,
          undefined,
          scopedActor,
        );
        assert.equal(createRead.status, 200, JSON.stringify(createRead.body));
        const createConfirm = await request(
          'POST',
          `/${createPlanAnswer.planId}/confirm`,
          { digest: createPlanAnswer.digest, acknowledged: true },
          scopedActor,
        );
        assert.equal(
          createConfirm.status,
          201,
          JSON.stringify(createConfirm.body),
        );
        const createJobId = createConfirm.body.jobId;
        const createdRow = await one(
          'SELECT action,requested_by,scope_name,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
          [createJobId],
        );
        assert.equal(createdRow.action, 'create-category');
        assert.equal(createdRow.requested_by, scopedActor);
        assert.equal(createdRow.scope_name, '/Schools/Smith');
        assert.equal(createdRow.target_org_unit_paths, null);
        await seed(
          'schema=PathName',
          'PathName',
          '/Schools/Smith',
          '"path-1"',
          [field(1, 'Note')],
        );

        // Edit, as the scoped schema manager.
        const editPlan = await request(
          'POST',
          '',
          {
            kind: 'edit-category',
            schemaId: 'schema=PathName',
            baseEtag: '"path-1"',
            draft: {
              displayName: '/Schools/Smith',
              fields: [draft(1, 'Note'), newDraft('Room')],
            },
          },
          scopedActor,
        );
        assert.equal(editPlan.status, 201, JSON.stringify(editPlan.body));
        const editConfirm = await request(
          'POST',
          `/${editPlan.body.planId}/confirm`,
          { digest: editPlan.body.digest, acknowledged: true },
          scopedActor,
        );
        assert.equal(editConfirm.status, 201, JSON.stringify(editConfirm.body));
        const editRow = await runJob(editConfirm.body.jobId);
        assert.equal(editRow.action, 'edit-category');

        // Delete, as the scoped schema manager, with the job run to its end.
        const deletePlan = await request(
          'POST',
          '',
          {
            kind: 'delete-category',
            schemaId: 'schema=PathName',
            baseEtag: '"path-1"',
          },
          scopedActor,
        );
        assert.equal(deletePlan.status, 201, JSON.stringify(deletePlan.body));
        const deleteConfirm = await request(
          'POST',
          `/${deletePlan.body.planId}/confirm`,
          {
            digest: deletePlan.body.digest,
            acknowledged: true,
            typedPhrase: deletePlan.body.phrase,
          },
          scopedActor,
        );
        assert.equal(
          deleteConfirm.status,
          201,
          JSON.stringify(deleteConfirm.body),
        );
        const deleteRow = await one(
          'SELECT action,requested_by,scope_name,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
          [deleteConfirm.body.jobId],
        );
        assert.equal(deleteRow.action, 'delete-category');
        assert.equal(deleteRow.requested_by, scopedActor);
        assert.equal(deleteRow.scope_name, '/Schools/Smith');
        assert.equal(deleteRow.target_org_unit_paths, null);
        const ran = await runJob(deleteConfirm.body.jobId);
        assert.equal(ran.action, 'delete-category');
      },
    );
  } finally {
    await app.close();
    const jobIds = (
      await migrator.query(
        `SELECT job_id FROM cc.jobs WHERE requested_by=ANY($1::uuid[]) AND type='userSchemaChange'`,
        [[actor, scopedActor]],
      )
    ).rows.map((row) => row.job_id);
    if (jobIds.length > 0) {
      await migrator.query(
        'DELETE FROM cc.job_publications WHERE job_id=ANY($1::uuid[])',
        [jobIds],
      );
      await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [jobIds]);
    }
    await migrator.query(
      'DELETE FROM cc.application_grants WHERE principal_id=$1',
      [actor],
    );
    await migrator.query('DELETE FROM cc.application_principals WHERE id=$1', [
      actor,
    ]);
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    await migrator.query('DELETE FROM cc.application_principals WHERE id=$1', [
      scopedActor,
    ]);
    await removeSeed([
      schemaId,
      'schema=StaffInfo',
      'schema=PaddedInfo',
      'schema=PathName',
      'schema=EditPath',
    ]);
    await rm(artifactDirectory, { recursive: true, force: true });
  }

  if (failures.length)
    throw new Error(
      `${failures.length} category plan HTTP checks failed: ${failures.join(', ')}`,
    );
  return results;
}
