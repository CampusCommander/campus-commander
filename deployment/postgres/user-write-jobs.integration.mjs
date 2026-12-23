import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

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
  const schemaIds = [];
  const userIds = [];
  const accessIds = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]?.result);
  const callOn = (client, text, values = []) =>
    client.query(text, values).then((answer) => answer.rows[0]?.result);
  const jobCount = async (jobId) =>
    Number(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
          [jobId],
        )
      ).n,
    );
  const orgUnitsBefore =
    (
      await adminRow(
        "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
        [customer],
      )
    )?.rows ?? [];
  const hierarchyBefore =
    (
      await adminRow(
        'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
        [customer],
      )
    )?.row ?? null;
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
      await clearJobs(admin, 'job_id=ANY($1::uuid[])', [ownJobs]);
    }
    jobIds.length = 0;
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
          ['cc.finish_user_category_confirm', 'uuid,integer,text,uuid,text'],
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
        // SC17: the four-argument finish form is gone, so no caller can write a category job
        // without its scope name.
        const old = await adminRow(
          `SELECT to_regprocedure('cc.finish_user_category_confirm(uuid,integer,text,uuid)') AS oid`,
        );
        assert.equal(old.oid, null);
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
            (SELECT removed_at IS NOT NULL FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND schema_id='schema=r8a-del') AS removed,
            (SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2) AS schemas,
            (SELECT read_at=$3::timestamptz FROM cc.user_attribute_category_state
              WHERE customer_id=$1) AS stamped`,
          [customer, purged, observedAt],
        );
        assert.equal(
          rows[0].categories,
          1,
          'the deleted category keeps its row',
        );
        assert.equal(
          rows[0].removed,
          true,
          'a succeeded category delete stamps removed_at',
        );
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
          `SELECT schema_id FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND removed_at IS NULL ORDER BY schema_id`,
          [customer],
        );
        const listedIds = afterListing.map((row) => row.schema_id);
        assert.equal(listedIds.includes('schema=r8a-list-2'), true);
        assert.equal(listedIds.includes('schema=r8a-list'), false);
        const omittedRow = await adminRow(
          `SELECT removed_at IS NOT NULL AS stamped FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-list'`,
          [customer],
        );
        assert.equal(
          omittedRow?.stamped,
          true,
          'the omitted listing category keeps its row with removed_at',
        );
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
          `SELECT schema_id FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND removed_at IS NULL ORDER BY schema_id`,
          [customer],
        );
        assert.deepEqual(
          unchanged.map((row) => row.schema_id),
          listedIds,
        );
      },
    );

    await check(
      'C8 W1: a later listing clears the stamp of a stamped category, and the one-category upsert clears it too',
      async () => {
        await seedCategory('schema=r8a-c8', 'r8aC8', '"c1"', ['One']);
        const deleteJob = await createCategoryJob('delete-category');
        const deleteExecution = await createExecution(deleteJob);
        const deleted = await apply(
          deleteExecution,
          entry({
            key: 'schema=r8a-c8',
            schemaName: 'r8aC8',
            observedAt: new Date().toISOString(),
          }),
        );
        assert.deepEqual(deleted, { applied: 1, schemaChanged: true });
        const stamped = await adminRow(
          `SELECT removed_at IS NOT NULL AS stamped FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-c8'`,
          [customer],
        );
        assert.equal(
          stamped?.stamped,
          true,
          'a succeeded category delete stamps removed_at',
        );
        const projection = await adminRow(
          'SELECT cc.user_attribute_categories_projection($1) AS result',
          [customer],
        );
        assert.equal(
          projection.result.categories.some(
            (category) => category.schemaId === 'schema=r8a-c8',
          ),
          false,
          'the category read skips the stamped row',
        );
        // A later listing that names the category clears the stamp.
        await admin(
          'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
          [
            customer,
            JSON.stringify([
              {
                schemaId: 'schema=r8a-c8',
                schemaName: 'r8aC8',
                displayName: 'R8a C8 listed',
                etag: '"c2"',
                fields: [{ fieldName: 'One' }],
              },
            ]),
            new Date().toISOString(),
          ],
        );
        const listed = await adminRow(
          `SELECT removed_at IS NULL AS live,etag FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-c8'`,
          [customer],
        );
        assert.equal(listed?.live, true, 'a later listing clears the stamp');
        assert.equal(listed?.etag, '"c2"');
        // A second delete stamps the row again; the one-category upsert clears the stamp.
        const secondJob = await createCategoryJob('delete-category');
        const secondExecution = await createExecution(secondJob);
        const second = await apply(
          secondExecution,
          entry({
            key: 'schema=r8a-c8',
            schemaName: 'r8aC8',
            observedAt: new Date().toISOString(),
          }),
        );
        assert.deepEqual(second, { applied: 1, schemaChanged: true });
        const restamped = await adminRow(
          `SELECT removed_at IS NOT NULL AS stamped FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-c8'`,
          [customer],
        );
        assert.equal(restamped?.stamped, true);
        await admin('SELECT cc.store_user_attribute_category($1,$2::jsonb)', [
          customer,
          JSON.stringify({
            schemaId: 'schema=r8a-c8',
            schemaName: 'r8aC8',
            displayName: 'R8a C8 one',
            etag: '"c3"',
            fields: [{ fieldName: 'One' }],
          }),
        ]);
        const upserted = await adminRow(
          `SELECT removed_at IS NULL AS live,etag FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-c8'`,
          [customer],
        );
        assert.equal(
          upserted?.live,
          true,
          'the one-category upsert clears the stamp',
        );
        assert.equal(upserted?.etag, '"c3"');
      },
    );

    await check(
      'C8 W2: a category name swap inside one listing succeeds, and a new category takes the name of a stamped category',
      async () => {
        await seedCategory('schema=r8a-swap-1', 'r8aSwapOne', '"s1"', ['One']);
        await seedCategory('schema=r8a-swap-2', 'r8aSwapTwo', '"s2"', ['Two']);
        const category = (schemaId, schemaName, etag) => ({
          schemaId,
          schemaName,
          displayName: schemaName,
          etag,
          fields: [{ fieldName: 'One' }],
        });
        await admin(
          'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
          [
            customer,
            JSON.stringify([
              category('schema=r8a-swap-1', 'r8aSwapTwo', '"s3"'),
              category('schema=r8a-swap-2', 'r8aSwapOne', '"s4"'),
            ]),
            new Date().toISOString(),
          ],
        );
        const swapped = await admin(
          `SELECT schema_id,schema_name FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id=ANY($2::text[]) AND removed_at IS NULL
            ORDER BY schema_id`,
          [customer, ['schema=r8a-swap-1', 'schema=r8a-swap-2']],
        );
        assert.deepEqual(
          swapped.map((row) => [row.schema_id, row.schema_name]),
          [
            ['schema=r8a-swap-1', 'r8aSwapTwo'],
            ['schema=r8a-swap-2', 'r8aSwapOne'],
          ],
          'the name swap inside one listing succeeds',
        );
        // Omit the holder of r8aSwapOne, then let a new category take that name.
        await admin(
          'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
          [
            customer,
            JSON.stringify([
              category('schema=r8a-swap-1', 'r8aSwapTwo', '"s5"'),
            ]),
            new Date().toISOString(),
          ],
        );
        const stamped = await adminRow(
          `SELECT schema_name,removed_at IS NOT NULL AS stamped
            FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-swap-2'`,
          [customer],
        );
        assert.equal(stamped?.schema_name, 'r8aSwapOne');
        assert.equal(stamped?.stamped, true);
        schemaIds.push('schema=r8a-swap-3');
        await admin(
          'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
          [
            customer,
            JSON.stringify([
              category('schema=r8a-swap-1', 'r8aSwapTwo', '"s6"'),
              category('schema=r8a-swap-3', 'r8aSwapOne', '"s7"'),
            ]),
            new Date().toISOString(),
          ],
        );
        const reused = await adminRow(
          `SELECT schema_name,removed_at IS NULL AS live
            FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='schema=r8a-swap-3'`,
          [customer],
        );
        assert.equal(reused?.schema_name, 'r8aSwapOne');
        assert.equal(
          reused?.live,
          true,
          'a new category takes the stamped name',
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
      'W7: the confirm transaction creates one typed CAT job with begin, create, and finish',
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
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
            [actor, 1, customer, jobId, 'r8aNew'],
          );
          assert.deepEqual(finished, { outcome: 'finished', jobId });
          await runtime.query('COMMIT');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        jobIds.push(jobId);
        const row = await adminRow(
          `SELECT type,kind,entity_type,display_id,scope_kind,status,action,scope_name,
            target_org_unit_paths
           FROM cc.jobs WHERE job_id=$1`,
          [jobId],
        );
        assert.equal(row.type, 'userSchemaChange');
        assert.equal(row.kind, 'user-schema-change');
        assert.equal(row.entity_type, 'user');
        assert.match(row.display_id, /^CAT-[0-9]+$/);
        assert.equal(row.scope_kind, 'devices');
        assert.equal(row.status, 'accepted');
        assert.equal(row.action, 'create-category');
        assert.equal(row.scope_name, 'r8aNew');
        assert.equal(row.target_org_unit_paths, null);
        await rejectCode(
          call(
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
            [actor, 1, customer, randomUUID(), 'r8aNew'],
          ),
          '22023',
        );
        for (const scopeName of [null, '', 'x'.repeat(201)])
          await rejectCode(
            call(
              'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
              [actor, 1, customer, jobId, scopeName],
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
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
            [actor, 1, customer, controlId, 'r8aNew'],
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
              'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
              [actor, 1, customer, refusedId, 'r8aNew'],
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
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           VALUES($1,'users:schema-manage',$2)
           ON CONFLICT DO NOTHING`,
          [actor, JSON.stringify({ kind: 'district', customerId: customer })],
        );
      },
    );

    const valueActor = await principal('value-actor', [
      'users:write',
      'users:bulk-actions',
      'users:read',
      'jobs:manage',
    ]);
    const writerOnly = await principal('value-writer', [
      'users:write',
      'users:read',
    ]);
    const futureAt = async () =>
      (
        await adminRow(
          `SELECT to_char((clock_timestamp()+interval '10 minutes') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
        )
      ).at;
    const valueSummary = async (overrides = {}) => ({
      createdBy: valueActor,
      permissionVersion: 1,
      scopeRevision: 1,
      expiresAt: await futureAt(),
      source: 'selection',
      etags: [{ schemaName: 'r8bCat', etag: '"v1"' }],
      ...overrides,
    });
    const valueBegin = (summary, jobId, overrides = {}) =>
      call(
        `SELECT cc.begin_user_value_confirm($1,$2,$3,$4,$5,$6::jsonb,$7::boolean,
        $8::boolean,$9::boolean) AS result`,
        [
          overrides.actor ?? summary.createdBy,
          overrides.version ?? 1,
          customer,
          overrides.generation ?? generation,
          jobId ?? randomUUID(),
          JSON.stringify(summary),
          overrides.digestMatches ?? true,
          overrides.conflict ?? false,
          overrides.hasEligible ?? true,
        ],
      );
    const valueJob = async (
      jobId = randomUUID(),
      actorId = valueActor,
      version = 1,
    ) => {
      const created = await call(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          actorId,
          version,
          customer,
          jobId,
          'userAttributeUpdate',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      jobIds.push(jobId);
      return { jobId, created };
    };
    const valueFinish = (actorId, jobId, bulk, version = 1) =>
      call('SELECT cc.finish_user_value_confirm($1,$2,$3,$4,$5) AS result', [
        actorId,
        version,
        customer,
        jobId,
        bulk,
      ]);
    const applyValues = (executionId, value, batch = 0) =>
      call(
        'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
        [customer, executionId, batch, JSON.stringify(value)],
      );
    const applyValuesRaw = (customerArg, executionId, value) =>
      runtime.query(
        'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
        [customerArg, executionId, 0, JSON.stringify(value)],
      );
    const valueEntry = (userId, overrides = {}) => ({
      userId,
      observed: { r8bCat: { Homeroom: 'B12' } },
      observedAt: new Date().toISOString(),
      covered: ['r8bCat'],
      ...overrides,
    });

    await check(
      'U1: the userAttributeUpdate type row and its four new functions carry the required definer grants',
      async () => {
        const row = await adminRow(
          `SELECT kind,entity_type,display_prefix AS "displayPrefix",
            number_sequence::regclass::text AS "numberSequence",
            start_permissions AS "startPermissions",cancel_permission AS "cancelPermission",
            coverage_action AS "coverageAction"
           FROM cc.job_type_kinds WHERE type='userAttributeUpdate'`,
        );
        assert.deepEqual(row, {
          kind: 'user-attribute-update',
          entity_type: 'user',
          displayPrefix: 'UAT',
          numberSequence: 'cc.job_number_uat',
          startPermissions: ['users:write'],
          cancelPermission: 'jobs:manage',
          coverageAction: null,
        });
        const functions = [
          ['cc.read_user_value_preview_base', 'uuid,integer'],
          ['cc.apply_user_attribute_job_values', 'text,uuid,integer,jsonb'],
          [
            'cc.begin_user_value_confirm',
            'uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean',
          ],
          ['cc.finish_user_value_confirm', 'uuid,integer,text,uuid,boolean'],
        ];
        for (const [name, args] of functions) {
          const signature = `${name}(${args})`;
          const grant = await adminRow(
            `SELECT p.prosecdef,
                EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS fixed,
                has_function_privilege('cc-app',$1,'EXECUTE') AS runtime,
                has_function_privilege('public',$1,'EXECUTE') AS open,
                has_function_privilege('pg_monitor',$1,'EXECUTE') AS other
               FROM pg_proc p
              WHERE p.oid=$1::regprocedure`,
            [signature],
          );
          assert.equal(grant?.prosecdef, true, `${name} definer`);
          assert.equal(grant?.fixed, true, `${name} search path`);
          assert.equal(grant?.runtime, true, `${name} cc-app`);
          assert.equal(grant?.open, false, `${name} PUBLIC`);
          assert.equal(grant?.other, false, `${name} another role`);
        }
        const tables = await adminRow(
          `SELECT count(*)::integer AS n FROM information_schema.tables
            WHERE table_schema='cc' AND table_name LIKE 'user_value_preview%'`,
        );
        assert.equal(tables.n, 0);
      },
    );

    await check(
      'U2: begin answers the released confirm outcomes for a file summary, including creator only, missing bulk grant, expiry, moved category, changed connection, and replay',
      async () => {
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const base = await valueSummary();
        assert.deepEqual(
          await valueBegin({ ...base, createdBy: randomUUID() }, undefined, {
            actor: valueActor,
          }),
          { outcome: 'not-found' },
        );
        assert.deepEqual(
          await valueBegin({ ...base, createdBy: noGrant }, undefined, {
            actor: noGrant,
          }),
          { outcome: 'forbidden' },
        );
        assert.deepEqual(
          await valueBegin({ ...base, createdBy: writerOnly }, undefined, {
            actor: writerOnly,
          }),
          { outcome: 'forbidden' },
        );
        assert.equal(
          (
            await valueBegin(
              {
                ...base,
                createdBy: writerOnly,
                source: 'edit-list',
                etags: [],
              },
              undefined,
              { actor: writerOnly },
            )
          ).outcome,
          'ready',
        );
        assert.deepEqual(
          await valueBegin({ ...base, permissionVersion: 2 }, undefined, {
            actor: valueActor,
          }),
          { outcome: 'forbidden' },
        );
        const expired = '2020-01-01T00:00:00.000Z';
        assert.deepEqual(await valueBegin({ ...base, expiresAt: expired }), {
          outcome: 'preview-expired',
          expiresAt: expired,
        });
        assert.deepEqual(
          await valueBegin({
            ...base,
            etags: [{ schemaName: 'r8bCat', etag: '"old"' }],
          }),
          { outcome: 'category-changed' },
        );
        assert.deepEqual(
          await valueBegin({
            ...base,
            etags: [{ schemaName: 'r8bMissing', etag: '"v1"' }],
          }),
          { outcome: 'category-changed' },
        );
        // The three summary answers keep today's order and come before the category checks.
        assert.deepEqual(
          await valueBegin(
            { ...base, etags: [{ schemaName: 'r8bCat', etag: '"old"' }] },
            undefined,
            { digestMatches: false },
          ),
          { outcome: 'preview-changed' },
        );
        assert.deepEqual(
          await valueBegin(
            { ...base, etags: [{ schemaName: 'r8bCat', etag: '"old"' }] },
            undefined,
            { conflict: true, hasEligible: false },
          ),
          { outcome: 'preview-conflict' },
        );
        assert.deepEqual(
          await valueBegin(
            { ...base, etags: [{ schemaName: 'r8bCat', etag: '"old"' }] },
            undefined,
            { hasEligible: false },
          ),
          { outcome: 'nothing-to-update' },
        );
        assert.deepEqual(
          await valueBegin(base, undefined, { generation: generation + 1 }),
          { outcome: 'connection-changed' },
        );
        const existingJob = await valueJob();
        const existing = await valueBegin(base, existingJob.jobId);
        assert.equal(existing.outcome, 'existing');
        assert.equal(existing.jobId, existingJob.jobId);
        assert.match(existing.displayId, /^UAT-[0-9]+$/);
        const ready = await valueBegin(base);
        assert.equal(ready.outcome, 'ready');
        assert.equal(ready.generation, generation);
        assert.match(ready.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(
          await rejectCode(
            call(
              `SELECT cc.begin_user_value_confirm($1,$2,$3,$4,$5,$6::jsonb,$7::boolean,
                  $8::boolean,$9::boolean) AS result`,
              [
                valueActor,
                1,
                customer,
                generation,
                randomUUID(),
                '[]',
                true,
                false,
                true,
              ],
            ),
            '22023',
          ),
          undefined,
        );
      },
    );

    await check(
      'U2b: value begin checks the stored scope revision before the frozen version and the existing receipt',
      async () => {
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const base = await valueSummary();
        const { scopeRevision: _omitted, ...withoutScope } = base;
        await rejectCode(valueBegin(withoutScope), '22023');
        await rejectCode(valueBegin({ ...base, scopeRevision: 1.5 }), '22023');
        const jobId = randomUUID();
        await valueJob(jobId);
        const before = await adminRow(
          `SELECT permission_version,scope_revision FROM cc.application_principals
            WHERE id=$1`,
          [valueActor],
        );
        await admin(
          `UPDATE cc.application_principals
              SET permission_version=permission_version+1,
                  scope_revision=scope_revision+1
            WHERE id=$1`,
          [valueActor],
        );
        try {
          const now = await adminRow(
            `SELECT permission_version,scope_revision FROM cc.application_principals
              WHERE id=$1`,
            [valueActor],
          );
          const preview = {
            ...base,
            permissionVersion: before.permission_version,
            scopeRevision: before.scope_revision,
          };
          assert.deepEqual(
            await valueBegin(preview, randomUUID(), {
              version: now.permission_version,
            }),
            { outcome: 'scope-changed' },
          );
          // A repeated confirm also answers scope-changed: the scope compare precedes the existing
          // receipt check.
          assert.deepEqual(
            await valueBegin(preview, jobId, {
              version: now.permission_version,
            }),
            { outcome: 'scope-changed' },
          );
        } finally {
          await admin(
            `UPDATE cc.application_principals
                SET permission_version=$2, scope_revision=$3
              WHERE id=$1`,
            [valueActor, before.permission_version, before.scope_revision],
          );
        }
      },
    );

    await check(
      'U2c: value begin answers scope-changed after narrow, widen, publish, and repeat, forbidden after a lost action or version alone, and an access save waits for the commit',
      async () => {
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const { default: pg } = await import('pg');
        const accessAdmin = await principal('s2b7-access-admin', []);
        await admin(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,\'platform-users:manage\',\'{"kind":"platform"}\'::jsonb)',
          [accessAdmin],
        );
        const baseUnits = [
          {
            orgUnitId: 's2b7-root',
            name: 'District',
            orgUnitPath: '/',
            parentOrgUnitId: null,
          },
          {
            orgUnitId: 's2b7-schools',
            name: 'Schools',
            orgUnitPath: '/Schools',
            parentOrgUnitId: 's2b7-root',
          },
          {
            orgUnitId: 's2b7-smith',
            name: 'Smith',
            orgUnitPath: '/Schools/Smith',
            parentOrgUnitId: 's2b7-schools',
          },
          {
            orgUnitId: 's2b7-smith-students',
            name: 'Smith Students',
            orgUnitPath: '/Schools/Smith/Students',
            parentOrgUnitId: 's2b7-smith',
          },
          {
            orgUnitId: 's2b7-jones',
            name: 'Jones',
            orgUnitPath: '/Schools/Jones',
            parentOrgUnitId: 's2b7-schools',
          },
        ];
        const refresh = (client, units) =>
          callOn(
            client,
            'SELECT cc.refresh_org_units($1,$2,$3,$4,$5::jsonb,$6,$7) AS result',
            [
              accessAdmin,
              1,
              customer,
              generation,
              JSON.stringify(units),
              null,
              randomUUID(),
            ],
          );
        const published = await refresh(runtime, baseUnits);
        assert.equal(published.failure, null, JSON.stringify(published));
        assert.equal(published.unitCount, baseUnits.length);
        const roleId = randomUUID();
        accessIds.roles.push(roleId);
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          roleId,
          'S2B7 Value Scope Role',
        ]);
        for (const action of ['users:write', 'users:bulk-actions'])
          await admin(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [roleId, action],
          );
        const collectionId = randomUUID();
        accessIds.collections.push(collectionId);
        await admin(
          `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name,revision,changed_at,changed_by)
           VALUES($1,$2,'S2B7 Value Scope',1,clock_timestamp(),$3)`,
          [collectionId, customer, accessAdmin],
        );
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,'s2b7-smith',true,'/Schools/Smith')`,
          [collectionId],
        );
        const scoped = await principal('s2b7-scoped-value', []);
        accessIds.principals.push(scoped);
        const assignmentId = randomUUID();
        accessIds.assignments.push(assignmentId);
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, scoped, roleId, collectionId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[scoped]]);
        const stateOf = (client, id) =>
          client
            .query(
              'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
              [id],
            )
            .then((answer) => answer.rows[0]);
        const saveCollection = (client, expected, entries) =>
          callOn(
            client,
            'SELECT cc.save_org_unit_collection($1,1,$2,$3,$4,$5::jsonb,$6) AS result',
            [
              accessAdmin,
              collectionId,
              expected,
              'S2B7 Value Scope',
              JSON.stringify(entries),
              randomUUID(),
            ],
          );
        const smithEntry = (includeDescendants) => [
          { orgUnitId: 's2b7-smith', includeDescendants },
        ];
        const summaryOf = async (state) => ({
          ...(await valueSummary()),
          createdBy: scoped,
          permissionVersion: state.permission_version,
          scopeRevision: state.scope_revision,
        });
        const initial = await stateOf(migrator, scoped);
        assert.equal(initial.permission_version, 1);
        assert.equal(initial.scope_revision, 2);

        // A repeated confirm of an existing job answers scope-changed after the scope move.
        const existingJob = randomUUID();
        await valueJob(existingJob, scoped, initial.permission_version);
        const frozen0 = await summaryOf(initial);
        await saveCollection(runtime, 1, smithEntry(false));
        const narrow = await stateOf(migrator, scoped);
        assert.equal(narrow.permission_version, 2);
        assert.ok(narrow.scope_revision > initial.scope_revision);
        assert.deepEqual(
          await valueBegin(frozen0, existingJob, {
            version: narrow.permission_version,
          }),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(existingJob), 1);
        const jobNarrow = randomUUID();
        assert.deepEqual(
          await valueBegin(frozen0, jobNarrow, {
            version: narrow.permission_version,
          }),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobNarrow), 0);

        // A save that widens the collection.
        const frozenNarrow = await summaryOf(narrow);
        await saveCollection(runtime, 2, smithEntry(true));
        const wide = await stateOf(migrator, scoped);
        assert.equal(wide.permission_version, 3);
        assert.ok(wide.scope_revision > narrow.scope_revision);
        const jobWiden = randomUUID();
        assert.deepEqual(
          await valueBegin(frozenNarrow, jobWiden, {
            version: wide.permission_version,
          }),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobWiden), 0);

        // A hierarchy publish moves the scope revision and keeps the permission version.
        const frozenWide = await summaryOf(wide);
        const renamed = baseUnits.map((unit) => ({
          ...unit,
          orgUnitPath: unit.orgUnitPath.startsWith('/Schools/Smith')
            ? `/Schools/Smith Elementary${unit.orgUnitPath.slice('/Schools/Smith'.length)}`
            : unit.orgUnitPath,
        }));
        await refresh(runtime, renamed);
        const publishedState = await stateOf(migrator, scoped);
        assert.equal(
          publishedState.permission_version,
          wide.permission_version,
          'A hierarchy publish keeps the permission version.',
        );
        assert.ok(publishedState.scope_revision > wide.scope_revision);
        const jobPublish = randomUUID();
        assert.deepEqual(
          await valueBegin(frozenWide, jobPublish, {
            version: publishedState.permission_version,
          }),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobPublish), 0);

        // A lost action answers forbidden before the revision, even though the recompute moved it.
        const beforeLost = await stateOf(migrator, scoped);
        const frozenLost = await summaryOf(beforeLost);
        await admin(
          "DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action='users:write'",
          [roleId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[scoped]]);
        const afterLost = await stateOf(migrator, scoped);
        assert.equal(
          afterLost.permission_version,
          beforeLost.permission_version,
        );
        assert.ok(afterLost.scope_revision > beforeLost.scope_revision);
        const jobLost = randomUUID();
        assert.deepEqual(
          await valueBegin(frozenLost, jobLost, {
            version: afterLost.permission_version,
          }),
          { outcome: 'forbidden' },
        );
        assert.equal(await jobCount(jobLost), 0);
        await admin(
          "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'users:write')",
          [roleId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[scoped]]);

        // A lost bulk action refuses a selection preview the same way.
        const beforeBulk = await stateOf(migrator, scoped);
        const frozenBulk = await summaryOf(beforeBulk);
        await admin(
          "DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action='users:bulk-actions'",
          [roleId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[scoped]]);
        const afterBulk = await stateOf(migrator, scoped);
        const jobNoBulk = randomUUID();
        assert.deepEqual(
          await valueBegin(frozenBulk, jobNoBulk, {
            version: afterBulk.permission_version,
          }),
          { outcome: 'forbidden' },
        );
        assert.equal(await jobCount(jobNoBulk), 0);
        await admin(
          "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'users:bulk-actions')",
          [roleId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[scoped]]);

        // A changed permission version alone keeps the same scope revision and answers forbidden.
        const beforeVersion = await stateOf(migrator, scoped);
        const frozenVersion = await summaryOf(beforeVersion);
        await admin(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [scoped],
        );
        try {
          const bumped = await stateOf(migrator, scoped);
          assert.equal(bumped.scope_revision, beforeVersion.scope_revision);
          const jobVersion = randomUUID();
          assert.deepEqual(
            await valueBegin(frozenVersion, jobVersion, {
              version: bumped.permission_version,
            }),
            { outcome: 'forbidden' },
          );
          assert.equal(await jobCount(jobVersion), 0);
        } finally {
          await admin(
            'UPDATE cc.application_principals SET permission_version=$2 WHERE id=$1',
            [scoped, beforeVersion.permission_version],
          );
        }

        // An access save during the open confirm waits for the commit.
        {
          const before = await stateOf(migrator, scoped);
          const frozen = await summaryOf(before);
          const jobId = randomUUID();
          const other = new pg.Client(runtime.connectionParameters);
          await other.connect();
          let pending = null;
          try {
            await runtime.query('BEGIN');
            const admitted = await valueBegin(frozen, jobId, {
              version: before.permission_version,
            });
            assert.equal(admitted.outcome, 'ready', JSON.stringify(admitted));
            await valueJob(jobId, scoped, before.permission_version);
            assert.deepEqual(
              await valueFinish(scoped, jobId, true, before.permission_version),
              { outcome: 'finished', jobId },
            );
            let settled = false;
            pending = other
              .query(
                'SELECT cc.save_org_unit_collection($1,1,$2,$3,$4,$5::jsonb,$6) AS result',
                [
                  accessAdmin,
                  collectionId,
                  3,
                  'S2B7 Value Scope',
                  JSON.stringify(smithEntry(false)),
                  randomUUID(),
                ],
              )
              .then((answer) => {
                settled = true;
                return answer.rows[0]?.result;
              });
            await new Promise((done) => setTimeout(done, 150));
            assert.equal(
              settled,
              false,
              'The access save waits on the global access lock.',
            );
            await runtime.query('COMMIT');
            const saved = await pending;
            assert.ok(saved?.collection, JSON.stringify(saved));
            const after = await stateOf(migrator, scoped);
            assert.ok(
              after.permission_version > before.permission_version,
              'The save runs after the commit.',
            );
            assert.ok(after.scope_revision > before.scope_revision);
          } catch (error) {
            await runtime.query('ROLLBACK').catch(() => undefined);
            await pending?.catch(() => undefined);
            throw error;
          } finally {
            await pending?.catch(() => undefined);
            await other.end().catch(() => undefined);
          }
        }
      },
    );

    await check(
      'U3: begin, create_job, and finish commit one typed UAT job with UAT display ID',
      async () => {
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const summary = await valueSummary();
        const jobId = randomUUID();
        await runtime.query('BEGIN');
        try {
          assert.equal((await valueBegin(summary, jobId)).outcome, 'ready');
          const created = await valueJob(jobId);
          assert.equal(created.created.jobId, jobId);
          assert.match(created.created.displayId, /^UAT-[0-9]+$/);
          assert.deepEqual(await valueFinish(valueActor, jobId, true), {
            outcome: 'finished',
            jobId,
          });
          await runtime.query('COMMIT');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        const row = await adminRow(
          'SELECT type,kind,entity_type,display_id,scope_kind,status,action,admitted_at FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(row.type, 'userAttributeUpdate');
        assert.equal(row.kind, 'user-attribute-update');
        assert.equal(row.entity_type, 'user');
        assert.match(row.display_id, /^UAT-[0-9]+$/);
        assert.equal(row.scope_kind, 'devices');
        assert.equal(row.status, 'accepted');
        assert.equal(row.action, null);
        assert.equal(row.admitted_at, null);
        await rejectCode(valueFinish(valueActor, randomUUID(), true), '22023');
      },
    );

    await check(
      'U4: apply_user_attribute_job_values replaces covered schemas, keeps other schemas, stamps freshness, and ignores an older observation',
      async () => {
        const first = await seedUser('value-one', {
          r8bCat: { Homeroom: 'B11', Room: '9' },
          Other: { Keep: 'yes' },
        });
        const stale = await seedUser('value-stale', {
          r8bCat: { Homeroom: 'B10' },
        });
        await admin(
          `UPDATE cc.users SET custom_schemas_changed_at=clock_timestamp()+interval '1 hour'
            WHERE customer_id=$1 AND user_id=$2`,
          [customer, stale],
        );
        const job = await valueJob();
        const executionId = await createExecution(job.jobId);
        const before = await publicationCount(job.jobId);
        const observedAt = new Date(Date.now() + 60_000).toISOString();
        const answer = await applyValues(executionId, [
          valueEntry(first, { observedAt }),
          valueEntry(stale, {
            observedAt,
            observed: { r8bCat: { Homeroom: 'B99', Room: '99' } },
          }),
        ]);
        assert.deepEqual(answer, { applied: 2, changed: [first] });
        const rows = await admin(
          `SELECT user_id,custom_schemas,custom_schemas_changed_at=$3::timestamptz AS stamped
             FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[]) ORDER BY user_id`,
          [customer, [first, stale], observedAt],
        );
        const byId = new Map(rows.map((row) => [row.user_id, row]));
        assert.deepEqual(byId.get(first).custom_schemas, {
          r8bCat: { Homeroom: 'B12' },
          Other: { Keep: 'yes' },
        });
        assert.equal(byId.get(first).stamped, true);
        assert.deepEqual(byId.get(stale).custom_schemas, {
          r8bCat: { Homeroom: 'B10' },
        });
        assert.equal(byId.get(stale).stamped, false);
        assert.equal(await publicationCount(job.jobId), before + 1);
        const repeat = await applyValues(executionId, [
          valueEntry(first, { observedAt }),
        ]);
        assert.deepEqual(repeat, { applied: 1, changed: [] });
        const cleared = await applyValues(executionId, [
          valueEntry(first, {
            observedAt: new Date(Date.now() + 120_000).toISOString(),
            observed: null,
            covered: ['r8bCat'],
          }),
        ]);
        assert.deepEqual(cleared, { applied: 1, changed: [] });
        const unchanged = await adminRow(
          'SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, first],
        );
        assert.deepEqual(unchanged.custom_schemas, {
          r8bCat: { Homeroom: 'B12' },
          Other: { Keep: 'yes' },
        });
      },
    );

    await check(
      'U5: apply_user_attribute_job_values refuses another customer, another type, and a terminal execution before any write, and a 404 user row stays when successes apply',
      async () => {
        const ok = await seedUser('value-ok', { r8bCat: { Homeroom: 'B11' } });
        const missing = await seedUser('value-404', {
          r8bCat: { Homeroom: 'B10' },
        });
        const job = await valueJob();
        const executionId = await createExecution(job.jobId);
        const observedAt = new Date(Date.now() + 60_000).toISOString();
        await rejectCode(
          applyValuesRaw('C01other-example', executionId, [
            valueEntry(ok, { observedAt }),
          ]),
          '22023',
        );
        const otherJobId = randomUUID();
        jobIds.push(otherJobId);
        await call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            actor,
            1,
            customer,
            otherJobId,
            'userSchemaChange',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            'edit-category',
          ],
        );
        const otherExecution = await createExecution(otherJobId, [
          'updateApiData',
          'verifyApiData',
          'updateEntityCache',
        ]);
        await rejectCode(
          applyValues(otherExecution, [valueEntry(ok, { observedAt })]),
          '22023',
        );
        const terminalJob = await valueJob();
        const terminalExecution = await createExecution(terminalJob.jobId);
        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, terminalExecution, 'failed', 0, 1, 'request-failed'],
        );
        const before = await publicationCount(terminalJob.jobId);
        await rejectCode(
          applyValues(terminalExecution, [valueEntry(ok, { observedAt })]),
          '22023',
        );
        assert.equal(await publicationCount(terminalJob.jobId), before);
        // G17: only the success of the batch reaches the cache; the 404 user row stays.
        const applied = await applyValues(executionId, [
          valueEntry(ok, { observedAt }),
        ]);
        assert.deepEqual(applied, { applied: 1, changed: [ok] });
        const kept = await adminRow(
          'SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, missing],
        );
        assert.deepEqual(kept.custom_schemas, { r8bCat: { Homeroom: 'B10' } });
      },
    );

    await check(
      'U7: a grant revoked between create and finish refuses the transaction, while a control keeps the grant',
      async () => {
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const summary = await valueSummary();
        await runtime.query('BEGIN');
        try {
          const controlId = randomUUID();
          assert.equal((await valueBegin(summary, controlId)).outcome, 'ready');
          await valueJob(controlId);
          assert.deepEqual(await valueFinish(valueActor, controlId, true), {
            outcome: 'finished',
            jobId: controlId,
          });
          await runtime.query('COMMIT');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        const refusedId = randomUUID();
        await runtime.query('BEGIN');
        try {
          assert.equal((await valueBegin(summary, refusedId)).outcome, 'ready');
          await valueJob(refusedId);
          await second.query(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [valueActor, 'users:write'],
          );
          await rejectCode(valueFinish(valueActor, refusedId, true), '42501');
          await runtime.query('ROLLBACK');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          await admin(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:write',$2) ON CONFLICT DO NOTHING`,
            [
              valueActor,
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
          throw error;
        }
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
              [refusedId],
            )
          ).n,
          0,
        );
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           VALUES($1,'users:write',$2) ON CONFLICT DO NOTHING`,
          [
            valueActor,
            JSON.stringify({ kind: 'district', customerId: customer }),
          ],
        );
        const refusedBulkId = randomUUID();
        await runtime.query('BEGIN');
        try {
          assert.equal(
            (await valueBegin(summary, refusedBulkId)).outcome,
            'ready',
          );
          await valueJob(refusedBulkId);
          await second.query(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [valueActor, 'users:bulk-actions'],
          );
          await rejectCode(
            valueFinish(valueActor, refusedBulkId, true),
            '42501',
          );
          await runtime.query('ROLLBACK');
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          await admin(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:bulk-actions',$2) ON CONFLICT DO NOTHING`,
            [
              valueActor,
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
          throw error;
        }
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
              [refusedBulkId],
            )
          ).n,
          0,
        );
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           VALUES($1,'users:bulk-actions',$2) ON CONFLICT DO NOTHING`,
          [
            valueActor,
            JSON.stringify({ kind: 'district', customerId: customer }),
          ],
        );
      },
    );

    await check(
      'U8: a repeated confirm answers the existing UAT receipt, and a concurrent confirm waits on the lock and reads the same job',
      async () => {
        const { default: pg } = await import('pg');
        await seedCategory('schema=r8b-cat', 'r8bCat', '"v1"', [
          'Homeroom',
          'Room',
        ]);
        const summary = await valueSummary();
        const jobId = randomUUID();
        const first = await valueBegin(summary, jobId);
        assert.equal(first.outcome, 'ready');
        await valueJob(jobId);
        assert.equal(
          (await valueFinish(valueActor, jobId, true)).outcome,
          'finished',
        );
        const replay = await valueBegin(summary, jobId);
        assert.equal(replay.outcome, 'existing');
        assert.equal(replay.jobId, jobId);
        assert.match(replay.displayId, /^UAT-[0-9]+$/);
        assert.equal(
          (await valueFinish(valueActor, jobId, true)).outcome,
          'finished',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
              [jobId],
            )
          ).n,
          1,
        );

        const concurrentId = randomUUID();
        const other = new pg.Client(runtime.connectionParameters);
        await other.connect();
        try {
          await runtime.query('BEGIN');
          assert.equal(
            (await valueBegin(summary, concurrentId)).outcome,
            'ready',
          );
          await valueJob(concurrentId);
          assert.equal(
            (await valueFinish(valueActor, concurrentId, true)).outcome,
            'finished',
          );
          let settled = false;
          const pending = other
            .query(
              `SELECT cc.begin_user_value_confirm($1,$2,$3,$4,$5,$6::jsonb,$7::boolean,
                $8::boolean,$9::boolean) AS result`,
              [
                valueActor,
                1,
                customer,
                generation,
                concurrentId,
                JSON.stringify(summary),
                true,
                false,
                true,
              ],
            )
            .then((answer) => {
              settled = true;
              return answer.rows[0]?.result;
            });
          await new Promise((done) => setTimeout(done, 150));
          assert.equal(
            settled,
            false,
            'The concurrent begin waits on the global lock.',
          );
          await runtime.query('COMMIT');
          const answer = await pending;
          assert.equal(answer.outcome, 'existing');
          assert.equal(answer.jobId, concurrentId);
          await other.query('COMMIT').catch(() => undefined);
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          await other.end().catch(() => undefined);
        }
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.jobs WHERE job_id=$1',
              [concurrentId],
            )
          ).n,
          1,
        );
      },
    );
  } finally {
    await reset();
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    // The check always writes its own units, so it deletes them and restores the saved state.
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    if (orgUnitsBefore.length > 0)
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(orgUnitsBefore)],
      );
    if (hierarchyBefore)
      await admin(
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
