import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * Slice 8a PostgreSQL checks: the `userSchemaChange` type row, the admission filter, the cache
 * apply function with its fences and obligations, and the two confirm halves with their two-session
 * finish refusal. Every check runs through the restricted runtime role and a real migrator
 * connection; no check calls Google.
 */
export async function qualifyUserWriteJobs({
  runtime,
  migrator,
  second,
  issuer,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const principals = [];
  const jobIds = [];
  const previewIds = [];
  const schemaIds = [];
  const userIds = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]?.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    await reset();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.code, code, error.message);
      return true;
    });
  const stateBefore = await adminRow(
    'SELECT to_jsonb(s) AS row FROM cc.user_attribute_category_state s WHERE s.customer_id=$1',
    [customer],
  );
  const categoriesBefore = await admin(
    'SELECT to_jsonb(c) AS row FROM cc.user_attribute_categories c WHERE c.customer_id=$1',
    [customer],
  );
  await migrator.query(
    'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
    [customer],
  );

  const principal = async (label, grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, issuer, `r8a-${label}-${id.slice(0, 8)}`],
    );
    for (const action of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          action,
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    return id;
  };
  const actor = await principal('actor', [
    'users:schema-manage',
    'users:read',
    'jobs:manage',
  ]);
  const noGrant = await principal('no-grant', ['users:read']);

  const createCategoryJob = async (action = 'edit-category') => {
    const jobId = randomUUID();
    const created = await call(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor,
        1,
        customer,
        jobId,
        'userSchemaChange',
        'job_execution',
        1,
        null,
        randomUUID(),
        null,
        action,
      ],
    );
    assert.equal(created.jobId, jobId);
    jobIds.push(jobId);
    return jobId;
  };
  const createExecution = async (jobId, steps) => {
    const result = await call(
      'SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result',
      [
        customer,
        jobId,
        'start',
        `kestra-${randomUUID()}`,
        steps ?? ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      ],
    );
    return result.executionId;
  };
  const seedCategory = async (id, name, etag, fields = ['One']) => {
    schemaIds.push(id);
    await admin(
      `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
        etag,fields,read_at)
       VALUES($1,$2,$3,$3,$4,$5,clock_timestamp())`,
      [
        customer,
        id,
        name,
        etag,
        JSON.stringify(fields.map((fieldName) => ({ fieldName }))),
      ],
    );
  };
  const seedUser = async (label, customSchemas) => {
    const userId = `r8a-${label}-${randomUUID().slice(0, 8)}`;
    userIds.push(userId);
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
        two_step_enrolled,custom_schemas,last_entity_sync)
       VALUES($1,$2,$3,'/Schools/R8a',false,false,false,$4,clock_timestamp())`,
      [
        customer,
        userId,
        `${userId}@example.org`,
        JSON.stringify(customSchemas),
      ],
    );
    return userId;
  };
  const entry = (overrides = {}) => ({
    key: 'schema=r8a-edit',
    outcome: 'succeeded',
    schemaName: 'r8aEdit',
    schema: null,
    categories: null,
    observedAt: new Date().toISOString(),
    removedFields: [],
    widenedFields: [],
    ...overrides,
  });
  const apply = (executionId, value, batch = 0) =>
    call('SELECT cc.apply_user_category_job($1,$2,$3,$4::jsonb) AS result', [
      customer,
      executionId,
      batch,
      JSON.stringify(value),
    ]);
  const applyRaw = (customerArg, executionId, value) =>
    runtime.query(
      'SELECT cc.apply_user_category_job($1,$2,$3,$4::jsonb) AS result',
      [customerArg, executionId, 0, JSON.stringify(value)],
    );
  const publicationCount = async (jobId) =>
    Number(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
          [jobId],
        )
      ).n,
    );
  const closeJob = async (jobId) => {
    await admin(
      `UPDATE cc.jobs SET status='completed',finished_at=COALESCE(finished_at,clock_timestamp())
        WHERE job_id=$1`,
      [jobId],
    );
  };

  /** Remove every row this check created, except the shared connection and state snapshot. */
  const reset = async () => {
    const ownJobs = [...jobIds];
    if (ownJobs.length > 0) {
      await admin(
        'DELETE FROM cc.job_publications WHERE job_id=ANY($1::uuid[])',
        [ownJobs],
      );
      await admin('DELETE FROM cc.jobs WHERE job_id=ANY($1::uuid[])', [
        ownJobs,
      ]);
    }
    jobIds.length = 0;
    if (previewIds.length > 0)
      await admin(
        'DELETE FROM cc.user_attribute_previews WHERE preview_id=ANY($1::uuid[])',
        [previewIds],
      );
    previewIds.length = 0;
    if (schemaIds.length > 0)
      await admin(
        'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=ANY($2::text[])',
        [customer, schemaIds],
      );
    schemaIds.length = 0;
    if (userIds.length > 0)
      await admin(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
        [customer, userIds],
      );
    userIds.length = 0;
    await admin(
      'DELETE FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    );
    if (stateBefore?.row)
      await admin(
        `INSERT INTO cc.user_attribute_category_state
         SELECT * FROM jsonb_populate_record(NULL::cc.user_attribute_category_state,$1)`,
        [JSON.stringify(stateBefore.row)],
      );
  };

  const future = (
    await adminRow(
      `SELECT to_char((clock_timestamp()+interval '10 minutes') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
    )
  ).at;
  const expired = (
    await adminRow(
      `SELECT to_char((clock_timestamp()-interval '1 minute') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
    )
  ).at;
  const plan = (overrides = {}) => ({
    createdBy: actor,
    permissionVersion: 1,
    expiresAt: future,
    action: 'create-category',
    schemaId: null,
    schemaName: 'r8aNew',
    baseEtag: null,
    ...overrides,
  });
  const begin = (planValue, overrides = {}) => {
    const jobId = overrides.jobId ?? randomUUID();
    if (!overrides.jobId) {
      // A begin call that returns ready creates no row; derive a fresh ID only for the call.
    }
    return call(
      `SELECT cc.begin_user_category_confirm($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result`,
      [
        overrides.actor ?? actor,
        overrides.version ?? 1,
        customer,
        overrides.generation ?? generation,
        jobId,
        JSON.stringify(planValue),
        overrides.digestMatches ?? true,
        overrides.phraseMatches ?? true,
      ],
    ).then((result) => ({ result, jobId }));
  };

  try {
    await check(
      'W1: the userSchemaChange type row, its definer search path, and its grants are set',
      async () => {
        const row = await adminRow(
          `SELECT kind,entity_type,display_prefix AS "displayPrefix",
            number_sequence::regclass::text AS "numberSequence",
            start_permissions AS "startPermissions",cancel_permission AS "cancelPermission",
            coverage_action AS "coverageAction"
           FROM cc.job_type_kinds WHERE type='userSchemaChange'`,
        );
        assert.deepEqual(row, {
          kind: 'user-schema-change',
          entity_type: 'user',
          displayPrefix: 'CAT',
          numberSequence: 'cc.job_number_cat',
          startPermissions: ['users:schema-manage'],
          cancelPermission: 'jobs:manage',
          coverageAction: null,
        });
        const functions = [
          ['cc.read_category_plan_base', 'uuid,integer'],
          ['cc.apply_user_category_job', 'text,uuid,integer,jsonb'],
          [
            'cc.begin_user_category_confirm',
            'uuid,integer,text,integer,uuid,jsonb,boolean,boolean',
          ],
          ['cc.finish_user_category_confirm', 'uuid,integer,text,uuid'],
        ];
        for (const [name, args] of functions) {
          const signature = `${name}(${args})`;
          const row = await adminRow(
            `SELECT p.prosecdef,
                EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS fixed,
                has_function_privilege('cc-app',$1,'EXECUTE') AS runtime,
                has_function_privilege('public',$1,'EXECUTE') AS open,
                has_function_privilege('pg_monitor',$1,'EXECUTE') AS other
               FROM pg_proc p
              WHERE p.oid=$1::regprocedure`,
            [signature],
          );
          assert.equal(row?.prosecdef, true, `${name} definer`);
          assert.equal(row?.fixed, true, `${name} search path`);
          assert.equal(row?.runtime, true, `${name} cc-app`);
          assert.equal(row?.open, false, `${name} PUBLIC`);
          assert.equal(row?.other, false, `${name} another role`);
        }
        const sql = await adminRow(
          `SELECT p.prosecdef, EXISTS(SELECT 1 FROM unnest(p.proconfig) c
              WHERE c LIKE 'search_path=%') AS fixed
             FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='cc' AND p.proname='admit_device_update_job'`,
        );
        assert.equal(sql.prosecdef, true);
        assert.equal(sql.fixed, true);
      },
    );

    await check(
      'W2: admission ignores a typed category job and still starts an untyped value job',
      async () => {
        const typedJob = await createCategoryJob('create-category');
        const previewId = randomUUID();
        previewIds.push(previewId);
        await admin(
          `INSERT INTO cc.user_attribute_previews(preview_id,customer_id,created_by,
            permission_version,generation,source,selected,eligible,unchanged,conflicts,expires_at)
           VALUES($1,$2,$3,1,$4,'edit-list',1,1,0,0,clock_timestamp()+interval '15 minutes')`,
          [previewId, customer, actor, generation],
        );
        const untypedJob = randomUUID();
        jobIds.push(untypedJob);
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id)
           VALUES($1,cc.job_display_id('UAT',nextval('cc.job_number_uat')),$2,
             'user-attribute-update','devices','user','accepted',$3,$4,1,$5)`,
          [untypedJob, customer, actor, generation, randomUUID()],
        );
        await admin(
          `INSERT INTO cc.user_attribute_update_jobs(job_id,preview_id,confirmed_by,
            confirmer_permission_version) VALUES($1,$2,$3,1)`,
          [untypedJob, previewId, actor],
        );
        const admitted = await call(
          'SELECT cc.admit_device_update_job($1) AS result',
          [customer],
        );
        assert.equal(admitted.jobId, untypedJob);
        assert.equal(admitted.kind, 'user-attribute-update');
        const rows = await admin(
          'SELECT job_id,status,admitted_at FROM cc.jobs WHERE job_id=ANY($1::uuid[])',
          [[typedJob, untypedJob]],
        );
        const byId = new Map(rows.map((row) => [row.job_id, row]));
        assert.equal(byId.get(untypedJob).status, 'running');
        assert.ok(byId.get(untypedJob).admitted_at);
        assert.equal(byId.get(typedJob).status, 'accepted');
        assert.equal(byId.get(typedJob).admitted_at, null);
        const typedDetail = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.user_schema_change_jobs WHERE job_id=$1',
          [typedJob],
        );
        assert.equal(typedDetail.n, 0);
        await closeJob(untypedJob);
        await closeJob(typedJob);
      },
    );

    await check(
      'W3: the cache apply stores an edited schema, removes a dropped attribute, widens a multi-valued one, and records one publication',
      async () => {
        await seedCategory('schema=r8a-edit', 'r8aEdit', '"e1"', [
          'First',
          'Tags',
          'Keep',
        ]);
        const edited = await seedUser('edit-one', {
          r8aEdit: { First: 'Ada', Tags: 'x', Keep: 'yes' },
        });
        const other = await seedUser('edit-other', { Other: { Value: 'y' } });
        const jobId = await createCategoryJob('edit-category');
        const executionId = await createExecution(jobId);
        const before = await publicationCount(jobId);
        const observedAt = new Date().toISOString();
        const answer = await apply(
          executionId,
          entry({
            observedAt,
            schema: {
              schemaId: 'schema=r8a-edit',
              schemaName: 'r8aEdit',
              displayName: 'R8a edit',
              etag: '"e2"',
              fields: [{ fieldName: 'Tags' }, { fieldName: 'Keep' }],
            },
            removedFields: ['First'],
            widenedFields: ['Tags'],
          }),
        );
        assert.deepEqual(answer, { applied: 1, schemaChanged: true });
        const category = await adminRow(
          `SELECT display_name,etag,fields FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-edit'`,
          [customer],
        );
        assert.equal(category.display_name, 'R8a edit');
        assert.equal(category.etag, '"e2"');
        assert.deepEqual(
          category.fields.map((field) => field.fieldName),
          ['Tags', 'Keep'],
        );
        const rows = await admin(
          'SELECT user_id,custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
          [customer, [edited, other]],
        );
        const values = new Map(
          rows.map((row) => [row.user_id, row.custom_schemas]),
        );
        assert.deepEqual(values.get(edited), {
          r8aEdit: { Tags: [{ value: 'x' }], Keep: 'yes' },
        });
        assert.deepEqual(values.get(other), { Other: { Value: 'y' } });
        assert.equal(await publicationCount(jobId), before + 1);
      },
    );

    await check(
      'W4: a delete purges the cached category and every cached user, and a refusal listing replaces the set while a failed listing keeps it',
      async () => {
        await seedCategory('schema=r8a-del', 'r8aDel', '"d1"', ['One']);
        const purged = await seedUser('del-user', {
          r8aDel: { One: 'a' },
          Other: { Value: 'b' },
        });
        const jobId = await createCategoryJob('delete-category');
        const executionId = await createExecution(jobId);
        const observedAt = new Date().toISOString();
        const answer = await apply(
          executionId,
          entry({
            key: 'schema=r8a-del',
            schemaName: 'r8aDel',
            observedAt,
          }),
        );
        assert.deepEqual(answer, { applied: 1, schemaChanged: true });
        const rows = await admin(
          `SELECT (SELECT count(*)::integer FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND schema_id='schema=r8a-del') AS categories,
            (SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2) AS schemas,
            (SELECT read_at=$3::timestamptz FROM cc.user_attribute_category_state
              WHERE customer_id=$1) AS stamped`,
          [customer, purged, observedAt],
        );
        assert.equal(rows[0].categories, 0);
        assert.deepEqual(rows[0].schemas, { Other: { Value: 'b' } });
        assert.equal(rows[0].stamped, true);

        await seedCategory('schema=r8a-list', 'r8aList', '"l1"', ['Old']);
        const refusalJob = await createCategoryJob('create-category');
        const refusalExecution = await createExecution(refusalJob);
        const listing = await apply(
          refusalExecution,
          entry({
            key: 'r8aList2',
            schemaName: 'r8aList',
            outcome: 'failed',
            observedAt: new Date().toISOString(),
            categories: [
              {
                schemaId: 'schema=r8a-list-2',
                schemaName: 'r8aList2',
                displayName: 'R8a list 2',
                etag: '"l2"',
                fields: [{ fieldName: 'Fresh' }],
              },
            ],
          }),
        );
        assert.deepEqual(listing, { applied: 1, schemaChanged: true });
        const afterListing = await admin(
          'SELECT schema_id FROM cc.user_attribute_categories WHERE customer_id=$1 ORDER BY schema_id',
          [customer],
        );
        const listedIds = afterListing.map((row) => row.schema_id);
        assert.equal(listedIds.includes('schema=r8a-list-2'), true);
        assert.equal(listedIds.includes('schema=r8a-list'), false);
        schemaIds.push('schema=r8a-list-2');
        const failedJob = await createCategoryJob('create-category');
        const failedExecution = await createExecution(failedJob);
        const failed = await apply(
          failedExecution,
          entry({
            key: 'r8aList3',
            schemaName: 'r8aList',
            outcome: 'failed',
            observedAt: new Date().toISOString(),
          }),
        );
        assert.deepEqual(failed, { applied: 1, schemaChanged: false });
        const unchanged = await admin(
          'SELECT schema_id FROM cc.user_attribute_categories WHERE customer_id=$1 ORDER BY schema_id',
          [customer],
        );
        assert.deepEqual(
          unchanged.map((row) => row.schema_id),
          listedIds,
        );
      },
    );

    await check(
      'W5: the cache apply refuses another customer, another type, and a terminal execution before any write',
      async () => {
        await seedCategory('schema=r8a-fence', 'r8aFence', '"f1"', ['One']);
        const jobId = await createCategoryJob('edit-category');
        const executionId = await createExecution(jobId);
        const value = entry({
          key: 'schema=r8a-fence',
          schemaName: 'r8aFence',
          schema: {
            schemaId: 'schema=r8a-fence',
            schemaName: 'r8aFence',
            displayName: 'Changed',
            etag: '"f2"',
            fields: [{ fieldName: 'One' }],
          },
        });
        const before = await publicationCount(jobId);
        await rejectCode(
          applyRaw('C01other-example', executionId, value),
          '22023',
        );
        const otherJob = randomUUID();
        jobIds.push(otherJob);
        await call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            actor,
            1,
            customer,
            otherJob,
            'userSync',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            'user-sync',
          ],
        );
        const otherExecution = await createExecution(otherJob, ['sync']);
        await rejectCode(apply(otherExecution, value), '22023');
        const terminalJob = await createCategoryJob('edit-category');
        const terminalExecution = await createExecution(terminalJob);
        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, terminalExecution, 'failed', 0, 1, 'request-failed'],
        );
        const terminalBefore = await publicationCount(terminalJob);
        await rejectCode(apply(terminalExecution, value), '22023');
        const category = await adminRow(
          `SELECT etag FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-fence'`,
          [customer],
        );
        assert.equal(category.etag, '"f1"');
        assert.equal(await publicationCount(jobId), before);
        assert.equal(await publicationCount(terminalJob), terminalBefore);
      },
    );

    await check(
      'W6: begin refuses a missing creator, a missing grant, a flat permission version, a replayed job, an expired plan, a changed digest or phrase, a moved category, and a changed connection',
      async () => {
        await seedCategory('schema=r8a-edit', 'r8aEdit', '"e1"', ['One']);
        const editPlan = (overrides = {}) =>
          plan({
            action: 'edit-category',
            schemaId: 'schema=r8a-edit',
            schemaName: 'r8aEdit',
            baseEtag: '"e1"',
            ...overrides,
          });
        assert.deepEqual(
          (await begin(editPlan(), { actor: randomUUID() })).result,
          { outcome: 'not-found' },
        );
        assert.deepEqual(
          (await begin(editPlan({ createdBy: noGrant }), { actor: noGrant }))
            .result,
          { outcome: 'forbidden' },
        );
        assert.deepEqual(
          (await begin(editPlan({ permissionVersion: 2 }))).result,
          { outcome: 'forbidden' },
        );
        const expiredAnswer = await begin(editPlan({ expiresAt: expired }));
        assert.equal(expiredAnswer.result.outcome, 'plan-expired');
        assert.equal(expiredAnswer.result.expiresAt, expired);
        assert.deepEqual(
          (await begin(editPlan(), { digestMatches: false })).result,
          { outcome: 'plan-changed' },
        );
        assert.deepEqual(
          (await begin(editPlan(), { phraseMatches: false })).result,
          { outcome: 'phrase-mismatch' },
        );
        assert.deepEqual(
          (await begin(editPlan({ baseEtag: '"old"' }))).result,
          { outcome: 'category-changed' },
        );
        assert.deepEqual(
          (await begin(editPlan({ schemaId: 'schema=r8a-missing' }))).result,
          { outcome: 'category-changed' },
        );
        assert.deepEqual(
          (await begin(editPlan(), { generation: generation + 1 })).result,
          { outcome: 'connection-changed' },
        );
        const existingJob = await createCategoryJob('edit-category');
        const existing = await begin(editPlan(), { jobId: existingJob });
        assert.equal(existing.result.outcome, 'existing');
        assert.equal(existing.result.jobId, existingJob);
        assert.match(existing.result.displayId, /^CAT-[0-9]+$/);
        const ready = await begin(plan(), { phraseMatches: true });
        assert.equal(ready.result.outcome, 'ready');
        assert.equal(ready.result.generation, generation);
        assert.match(ready.result.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
        const readyEdit = await begin(editPlan());
        assert.equal(readyEdit.result.outcome, 'ready');
      },
    );

    await check(
      'W7: the confirm transaction creates one typed CAT job with begin, create, and finish, and adds no plan row',
      async () => {
        const jobId = randomUUID();
        const planValue = plan();
        await runtime.query('BEGIN');
        try {
          const begun = await begin(planValue, { jobId });
          assert.equal(begun.result.outcome, 'ready');
          const created = await call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              actor,
              1,
              customer,
              jobId,
              'userSchemaChange',
              'job_execution',
              1,
              null,
              randomUUID(),
              null,
              'create-category',
            ],
          );
          assert.equal(created.jobId, jobId);
          assert.match(created.displayId, /^CAT-[0-9]+$/);
          const finished = await call(
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4) AS result',
            [actor, 1, customer, jobId],
          );
          assert.deepEqual(finished, { outcome: 'finished', jobId });
          await runtime.query('COMMIT');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        jobIds.push(jobId);
        const row = await adminRow(
          'SELECT type,kind,entity_type,display_id,scope_kind,status,action FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(row.type, 'userSchemaChange');
        assert.equal(row.kind, 'user-schema-change');
        assert.equal(row.entity_type, 'user');
        assert.match(row.display_id, /^CAT-[0-9]+$/);
        assert.equal(row.scope_kind, 'devices');
        assert.equal(row.status, 'accepted');
        assert.equal(row.action, 'create-category');
        const oldRows = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.user_category_plans WHERE created_by=$1',
          [actor],
        );
        assert.equal(oldRows.n, 0);
        const oldDetail = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.user_schema_change_jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(oldDetail.n, 0);
        await rejectCode(
          call(
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4) AS result',
            [actor, 1, customer, randomUUID()],
          ),
          '22023',
        );
      },
    );

    await check(
      'W8: a grant revoked between create and finish refuses the transaction, while the control keeps the grant',
      async () => {
        // The control: the grant stays and the same three calls commit one job.
        const controlId = randomUUID();
        await runtime.query('BEGIN');
        try {
          assert.equal(
            (await begin(plan(), { jobId: controlId })).result.outcome,
            'ready',
          );
          await call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              actor,
              1,
              customer,
              controlId,
              'userSchemaChange',
              'job_execution',
              1,
              null,
              randomUUID(),
              null,
              'create-category',
            ],
          );
          const finished = await call(
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4) AS result',
            [actor, 1, customer, controlId],
          );
          assert.deepEqual(finished, { outcome: 'finished', jobId: controlId });
          await runtime.query('COMMIT');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        jobIds.push(controlId);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
              [controlId],
            )
          ).n,
          1,
        );

        // The refusal: the second session deletes users:schema-manage after create, before finish.
        const refusedId = randomUUID();
        await runtime.query('BEGIN');
        try {
          assert.equal(
            (await begin(plan(), { jobId: refusedId })).result.outcome,
            'ready',
          );
          await call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              actor,
              1,
              customer,
              refusedId,
              'userSchemaChange',
              'job_execution',
              1,
              null,
              randomUUID(),
              null,
              'create-category',
            ],
          );
          await second.query(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [actor, 'users:schema-manage'],
          );
          await rejectCode(
            call(
              'SELECT cc.finish_user_category_confirm($1,$2,$3,$4) AS result',
              [actor, 1, customer, refusedId],
            ),
            '42501',
          );
          await runtime.query('ROLLBACK');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          await admin(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:schema-manage',$2)
             ON CONFLICT DO NOTHING`,
            [actor, JSON.stringify({ kind: 'district', customerId: customer })],
          );
          throw error;
        }
        const absent = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
          [refusedId],
        );
        assert.equal(absent.n, 0);
        const planRows = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.user_category_plans WHERE created_by=$1',
          [actor],
        );
        assert.equal(planRows.n, 0);
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           VALUES($1,'users:schema-manage',$2)
           ON CONFLICT DO NOTHING`,
          [actor, JSON.stringify({ kind: 'district', customerId: customer })],
        );
      },
    );
  } finally {
    await reset();
    for (const id of principals) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
    await admin(
      'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1',
      [customer],
    ).catch(() => undefined);
    for (const row of categoriesBefore)
      await admin(
        `INSERT INTO cc.user_attribute_categories
         SELECT * FROM jsonb_populate_record(NULL::cc.user_attribute_categories,$1)`,
        [JSON.stringify(row.row)],
      ).catch(() => undefined);
    await admin(
      'UPDATE cc.google_connection SET active=$1 WHERE customer_id=$2',
      [wasActive, customer],
    ).catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`User write job checks failed: ${failures.join(' | ')}`);
  return results;
}
