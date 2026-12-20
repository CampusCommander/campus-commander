import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UserAttributeCategoriesRoute } from '../../api/src/app/users/user-attribute-categories.ts';

/**
 * K8: the users API SQL. The read gate accepts users:read, the sync state reads as the connection
 * answers, the abandon reads its one failure, the attribute helpers answer the filter of
 * baseline default 4, and the category cache of document B section 9 replaces its whole set.
 */
export async function qualifyUserApi({
  runtime,
  migrator,
  issuer,
  connect,
  close,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const principals = [];
  const users = [];
  const results = [];
  const failures = [];
  const result = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]?.result);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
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
  const rejects = async (promise, code, detail) => {
    try {
      await promise;
    } catch (error) {
      if (code && error.code !== code)
        throw new Error(
          `error ${error.code} instead of ${code}: ${error.message}`,
        );
      if (detail && error.detail !== detail)
        throw new Error(
          `detail ${error.detail} instead of ${detail}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${code ?? ''}`);
  };
  const createPrincipal = async (label, grants, options = {}) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,permission_version,enabled) VALUES($1,$2,$3,$4,$5,$6)',
      [
        id,
        issuer,
        `k8-${label}-${id}`,
        `K8 ${label}`,
        options.version ?? 1,
        options.enabled ?? true,
      ],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    principals.push(id);
    return id;
  };
  const district = (action) => [
    action,
    { kind: 'district', customerId: customer },
  ];

  const reader = await createPrincipal('reader', [district('users:read')]);
  const deviceOnly = await createPrincipal('device-only', [
    district('devices:read'),
  ]);
  const disabled = await createPrincipal('disabled', [district('users:read')], {
    enabled: false,
  });
  const staleVersion = await createPrincipal('stale-version', [
    district('users:read'),
  ]);
  const platform = await createPrincipal('platform', [
    ['users:read', { kind: 'platform' }],
  ]);
  await migrator.query(
    `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
     VALUES($1,$2,clock_timestamp(),0) ON CONFLICT(customer_id) DO NOTHING`,
    [customer, generation],
  );
  const waitForLock = async (pid) => {
    let blockers = [];
    for (let attempt = 0; attempt < 400; attempt++) {
      // pg_blocking_pids reads the lock manager and needs no pg_stat_activity visibility.
      const seen = await adminRow('SELECT pg_blocking_pids($1) AS blockers', [
        pid,
      ]);
      blockers = seen?.blockers ?? [];
      if (blockers.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(
      `The call did not wait for its lock: ${JSON.stringify(blockers)}`,
    );
  };
  try {
    await check(
      'K8 the read gate accepts users:read for the district',
      async () => {
        const row = await adminRow(
          "SELECT * FROM cc.entity_job_reader($1,$2,'user')",
          [reader, 1],
        );
        assert.equal(row.customer_id, customer);
        assert.equal(row.generation, generation);
        const platformRow = await adminRow(
          "SELECT * FROM cc.entity_job_reader($1,$2,'user')",
          [platform, 1],
        );
        assert.equal(platformRow.customer_id, customer);
      },
    );

    await check('K8 the read gate refuses a device-only grant', async () => {
      await rejects(
        result('SELECT cc.read_user_sync($1,$2) AS result', [deviceOnly, 1]),
        '42501',
      );
      await rejects(
        adminRow("SELECT * FROM cc.entity_job_reader($1,$2,'user')", [
          deviceOnly,
          1,
        ]),
        '42501',
      );
    });

    await check('K8 the read gate refuses a disabled principal', async () => {
      await rejects(
        result('SELECT cc.read_user_sync($1,$2) AS result', [disabled, 1]),
        '42501',
      );
    });

    await check(
      'K8 the read gate refuses a stale permission version',
      async () => {
        await rejects(
          result('SELECT cc.read_user_sync($1,$2) AS result', [reader, 2]),
          '42501',
        );
      },
    );

    await check(
      'K8 the sync state carries the projection of the customer',
      async () => {
        const state = await result(
          'SELECT cc.read_user_sync($1,$2) AS result',
          [reader, 1],
        );
        assert.equal(state.customerId, customer);
        assert.equal(typeof state.generation, 'number');
        assert.equal(typeof state.status, 'string');
        assert.equal(typeof state.userCount, 'number');
        assert.equal(typeof state.stale, 'boolean');
        assert.equal(
          state.observedAt === null || typeof state.observedAt === 'string',
          true,
        );
      },
    );

    await check(
      'K8 the attribute helpers read a value, a list, and a number',
      async () => {
        const single = await adminRow(
          `SELECT cc.user_attribute_values('"B12"'::jsonb) AS values,
          cc.user_attribute_has_value('"No"'::jsonb) AS present`,
        );
        assert.deepEqual(single.values, ['B12']);
        assert.equal(single.present, true);

        const list = await adminRow(
          `SELECT cc.user_attribute_values('[{"value":"a"},{"value":"b"}]'::jsonb) AS values`,
        );
        assert.deepEqual(list.values, ['a', 'b']);

        const empty = await adminRow(
          `SELECT cc.user_attribute_values('[]'::jsonb) AS values,
          cc.user_attribute_has_value('[]'::jsonb) AS present,
          cc.user_attribute_has_value('null'::jsonb) AS absent,
          cc.user_attribute_has_value('false'::jsonb) AS no_answer,
          cc.user_attribute_has_value(NULL::jsonb) AS nothing`,
        );
        assert.deepEqual(empty.values, []);
        assert.equal(empty.present, false);
        assert.equal(empty.absent, false);
        assert.equal(empty.no_answer, true);
        assert.equal(empty.nothing, false);

        const numbers = await adminRow(
          `SELECT cc.user_attribute_numbers('7'::jsonb) AS num,
          cc.user_attribute_numbers('"8.5"'::jsonb) AS text,
          cc.user_attribute_numbers('"abc"'::jsonb) AS other,
          cc.user_attribute_numbers('["3","x"]'::jsonb) AS mixed,
          cc.user_attribute_numbers('"1e1000000000"'::jsonb) AS huge,
          cc.user_attribute_numbers('["3","1e1000000000",4]'::jsonb) AS huge_mixed,
          cc.user_attribute_number('1e1000000000') AS huge_bound,
          cc.user_attribute_number('8.5') AS ordinary_bound`,
        );
        assert.deepEqual(numbers.num, [7]);
        assert.deepEqual(numbers.text, [8.5]);
        assert.deepEqual(numbers.other, []);
        assert.deepEqual(numbers.mixed, [3]);
        // A legal text value that numeric cannot represent is omitted, never cast (R5).
        assert.deepEqual(numbers.huge, []);
        assert.deepEqual(numbers.huge_mixed, [3, 4]);
        assert.equal(numbers.huge_bound, null);
        assert.equal(Number(numbers.ordinary_bound), 8.5);
      },
    );

    const userId = `k8-${randomUUID()}`;
    users.push(userId);
    await migrator.query(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
        two_step_enrolled,last_entity_sync,custom_schemas)
       VALUES($1,$2,$3,'/K8',false,false,true,clock_timestamp(),$4)`,
      [
        customer,
        userId,
        `${userId}@example.org`,
        JSON.stringify({
          StudentInfo: { Homeroom: 'B12', GradeLevel: 7, Programs: ['A', 'B'] },
        }),
      ],
    );
    const field = (fieldName, fieldType) => ({
      fieldId: `${fieldName}-id`,
      fieldName,
      displayName: fieldName,
      fieldType,
      multiValued: fieldName === 'Programs',
      indexed: true,
      readAccessType: 'ADMINS_AND_SELF',
      numericIndexingSpec: null,
    });
    const categories = [
      {
        schemaId: 'student-info',
        schemaName: 'StudentInfo',
        displayName: 'Student info',
        etag: '"etag-1"',
        fields: [
          field('Homeroom', 'STRING'),
          field('GradeLevel', 'INT64'),
          field('Programs', 'STRING'),
          field('Empty', 'BOOL'),
        ],
      },
    ];

    await check(
      'K8 a category read answers the holders of each attribute',
      async () => {
        const stored = await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify(categories),
            '2026-01-01T00:00:00Z',
          ],
        );
        assert.equal(stored.categories.length, 1);
        const [category] = stored.categories;
        assert.equal(category.schemaName, 'StudentInfo');
        assert.equal(category.holders, 1);
        assert.deepEqual(
          category.fields.map((entry) => [entry.fieldName, entry.holders]),
          [
            ['Homeroom', 1],
            ['GradeLevel', 1],
            ['Programs', 1],
            ['Empty', 0],
          ],
        );
        assert.equal(category.readAt, '2026-01-01T00:00:00+00:00');
        assert.deepEqual(stored.limits, {
          categories: 1,
          categoryLimit: 100,
          attributes: 4,
          attributeLimit: 100,
        });
        assert.equal(stored.observedAt, '2026-01-01T00:00:00+00:00');
      },
    );

    await check('K8 a second read replaces the whole cached set', async () => {
      const stored = await result(
        'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
        [reader, 1, customer, '[]', '2026-01-02T00:00:00Z'],
      );
      assert.deepEqual(stored.categories, []);
      assert.deepEqual(stored.limits, {
        categories: 0,
        categoryLimit: 100,
        attributes: 0,
        attributeLimit: 100,
      });
      // The successful empty read keeps its observation time (R2).
      assert.equal(stored.observedAt, '2026-01-02T00:00:00+00:00');
    });

    await check(
      'K8 an empty category read stays current for its day',
      async () => {
        const clock = { now: Date.parse('2026-02-10T00:00:00.000Z') };
        const starts = [];
        let waits = 0;
        const route = new UserAttributeCategoriesRoute(
          {
            connection: async () => ({ customerId: customer, generation }),
            cached: async () =>
              result(
                'SELECT cc.read_user_attribute_categories($1,$2) AS result',
                [reader, 1],
              ),
            startStale: async (...args) => {
              starts.push(args);
            },
            refresh: async () => {
              waits += 1;
              return {
                status: 'completed',
                failure: null,
                timedOut: false,
                jobId: null,
              };
            },
          },
          { now: () => clock.now },
        );
        // An empty snapshot from a day and an hour ago is stale. The tab read answers it at
        // once and starts one background job; it reads no Google value inline (Ruling 5).
        const staleAt = new Date(clock.now - 25 * 3_600_000).toISOString();
        await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [reader, 1, customer, '[]', staleAt],
        );
        const first = await route.read({});
        assert.deepEqual(first.categories, []);
        assert.equal(Date.parse(first.observedAt), Date.parse(staleAt));
        assert.equal(starts.length, 1);
        assert.equal(starts[0][1], customer);
        assert.match(starts[0][2], /^[0-9a-f-]{36}$/);
        assert.equal(waits, 0);
        // The completed job stores the empty snapshot with its read time. While it is current
        // the tab read answers alone, with no new read and no new job.
        await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [reader, 1, customer, '[]', new Date(clock.now).toISOString()],
        );
        const second = await route.read({});
        assert.deepEqual(second.categories, []);
        assert.equal(Date.parse(second.observedAt), clock.now);
        assert.equal(starts.length, 1);
        assert.equal(waits, 0);
        // A day later the empty snapshot is stale again and starts one more job.
        clock.now += 24 * 3_600_000;
        const third = await route.read({});
        assert.deepEqual(third.categories, []);
        assert.equal(Date.parse(third.observedAt), clock.now - 24 * 3_600_000);
        assert.equal(starts.length, 2);
        assert.equal(waits, 0);
      },
    );

    await check(
      'K8 concurrent replacements keep one complete snapshot',
      async () => {
        const snapshot = (names, readAt) => [
          JSON.stringify(
            names.map((name) => ({
              schemaId: `schema-${name}`,
              schemaName: name,
              displayName: `Category ${name}`,
              etag: null,
              fields: [field(`${name}Field`, 'STRING')],
            })),
          ),
          readAt,
        ];
        const first = await connect('cc-app', 'cc-app');
        const second = await connect('cc-app', 'cc-app');
        const stored = async () =>
          (
            await adminRow(
              'SELECT array_agg(schema_name ORDER BY schema_name) AS names FROM cc.user_attribute_categories WHERE customer_id=$1 AND removed_at IS NULL',
              [customer],
            )
          ).names;
        try {
          await result(
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, '[]', '2026-01-03T00:00:00Z'],
          );
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          // Disjoint snapshots: the second replaces the first whole.
          const [alpha, alphaAt] = snapshot(['Alpha'], '2026-01-04T00:00:00Z');
          const [beta, betaAt] = snapshot(['Beta'], '2026-01-05T00:00:00Z');
          await first.query('BEGIN');
          await first.query(
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, alpha, alphaAt],
          );
          const pendingBeta = second.query(
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, beta, betaAt],
          );
          pendingBeta.catch(() => undefined);
          await waitForLock(pid);
          await first.query('COMMIT');
          await pendingBeta;
          assert.deepEqual(await stored(), ['Beta']);
          // Overlapping snapshots: no unique conflict and no merged set.
          const [overlapA, overlapAAt] = snapshot(
            ['Beta', 'Gamma'],
            '2026-01-06T00:00:00Z',
          );
          const [overlapB, overlapBAt] = snapshot(
            ['Gamma', 'Delta'],
            '2026-01-07T00:00:00Z',
          );
          await first.query('BEGIN');
          await first.query(
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, overlapA, overlapAAt],
          );
          const pendingOverlap = second.query(
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, overlapB, overlapBAt],
          );
          pendingOverlap.catch(() => undefined);
          await waitForLock(pid);
          await first.query('COMMIT');
          await pendingOverlap;
          assert.deepEqual(await stored(), ['Delta', 'Gamma']);
        } finally {
          await first.query('ROLLBACK').catch(() => undefined);
          await close(first);
          await close(second);
        }
      },
    );

    await check('K8 the category store refuses an invalid set', async () => {
      await rejects(
        result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [reader, 1, customer, '{"a":1}', '2026-01-02T00:00:00Z'],
        ),
        '22023',
      );
      await rejects(
        result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [reader, 1, customer, '[]', null],
        ),
        '22023',
      );
      await rejects(
        result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [reader, 1, 'C0000000', '[]', '2026-01-02T00:00:00Z'],
        ),
        'P0001',
        'connection-changed',
      );
    });

    // C8: Audit card 8, the soft delete of user attribute categories.
    await check(
      'C8 CA1: a category that a listing omits keeps its row with removed_at, and the category read skips it',
      async () => {
        const alpha = {
          schemaId: 'c8-alpha',
          schemaName: 'C8Alpha',
          displayName: 'C8 Alpha',
          etag: '"a1"',
          fields: [field('AlphaField', 'STRING')],
        };
        const beta = {
          schemaId: 'c8-beta',
          schemaName: 'C8Beta',
          displayName: 'C8 Beta',
          etag: '"b1"',
          fields: [field('BetaField', 'STRING')],
        };
        const first = await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify([alpha, beta]),
            '2026-03-01T00:00:00Z',
          ],
        );
        assert.deepEqual(
          first.categories.map((category) => category.schemaId).sort(),
          ['c8-alpha', 'c8-beta'],
        );
        const after = await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify([alpha]),
            '2026-03-01T01:00:00Z',
          ],
        );
        assert.deepEqual(
          after.categories.map((category) => category.schemaId),
          ['c8-alpha'],
          'the category read skips the omitted category',
        );
        assert.equal(after.limits.categories, 1);
        const rows = await adminRow(
          `SELECT (SELECT removed_at IS NOT NULL FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND schema_id='c8-beta') AS beta_stamped,
            (SELECT removed_at IS NULL FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND schema_id='c8-alpha') AS alpha_live,
            (SELECT count(*)::int FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND schema_id IN ('c8-alpha','c8-beta')) AS total`,
          [customer],
        );
        assert.equal(
          rows.beta_stamped,
          true,
          'the omitted category keeps its row with removed_at',
        );
        assert.equal(rows.alpha_live, true);
        assert.equal(rows.total, 2);
        const projection = await adminRow(
          'SELECT cc.user_attribute_categories_projection($1) AS result',
          [customer],
        );
        assert.deepEqual(
          projection.result.categories.map((category) => category.schemaId),
          ['c8-alpha'],
          'the one-argument projection skips the stamped category',
        );
        const scoped = await adminRow(
          "SELECT cc.user_attribute_categories_projection($1,$2,'scoped') AS result",
          [customer, reader],
        );
        assert.deepEqual(
          scoped.result.categories.map((category) => category.schemaId),
          ['c8-alpha'],
          'the scoped projection skips the stamped category',
        );
      },
    );

    await check(
      'C8 CA2: a category name swap inside one listing succeeds, and a new category takes the name of a stamped category',
      async () => {
        const one = {
          schemaId: 'c8-one',
          schemaName: 'C8One',
          displayName: 'C8 One',
          etag: '"o1"',
          fields: [field('OneField', 'STRING')],
        };
        const two = {
          schemaId: 'c8-two',
          schemaName: 'C8Two',
          displayName: 'C8 Two',
          etag: '"t1"',
          fields: [field('TwoField', 'STRING')],
        };
        await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify([one, two]),
            '2026-03-02T00:00:00Z',
          ],
        );
        // The names swap inside one listing: c8-one takes C8Two and c8-two takes C8One.
        const swapped = [
          { ...one, schemaName: 'C8Two', displayName: 'C8 Two moved' },
          { ...two, schemaName: 'C8One', displayName: 'C8 One moved' },
        ];
        const answer = await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify(swapped),
            '2026-03-02T01:00:00Z',
          ],
        );
        assert.deepEqual(
          answer.categories
            .map(({ schemaId, schemaName }) => [schemaId, schemaName])
            .sort(),
          [
            ['c8-one', 'C8Two'],
            ['c8-two', 'C8One'],
          ],
        );
        // Omit c8-two: it is stamped and leaves the live name index.
        const keptOne = {
          ...one,
          schemaName: 'C8Two',
          displayName: 'C8 Two moved',
        };
        await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify([keptOne]),
            '2026-03-02T02:00:00Z',
          ],
        );
        const stamped = await adminRow(
          `SELECT schema_name,removed_at IS NOT NULL AS stamped
            FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='c8-two'`,
          [customer],
        );
        assert.equal(stamped.schema_name, 'C8One');
        assert.equal(
          stamped.stamped,
          true,
          'the omitted category keeps its row with removed_at',
        );
        // A new category takes the name of the stamped category.
        const three = {
          schemaId: 'c8-three',
          schemaName: 'C8One',
          displayName: 'C8 One replacement',
          etag: '"r1"',
          fields: [field('ThreeField', 'STRING')],
        };
        const reused = await result(
          'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
          [
            reader,
            1,
            customer,
            JSON.stringify([keptOne, three]),
            '2026-03-02T03:00:00Z',
          ],
        );
        assert.deepEqual(
          reused.categories
            .map(({ schemaId, schemaName }) => [schemaId, schemaName])
            .sort(),
          [
            ['c8-one', 'C8Two'],
            ['c8-three', 'C8One'],
          ],
        );
        const replacement = await adminRow(
          `SELECT schema_name,removed_at IS NULL AS live
            FROM cc.user_attribute_categories
            WHERE customer_id=$1 AND schema_id='c8-three'`,
          [customer],
        );
        assert.equal(replacement.schema_name, 'C8One');
        assert.equal(replacement.live, true);
      },
    );

    await check(
      'K8 the category read refuses a device-only grant',
      async () => {
        await rejects(
          result('SELECT cc.read_user_attribute_categories($1,$2) AS result', [
            deviceOnly,
            1,
          ]),
          '42501',
        );
      },
    );

    await check('K8 the category credential needs users:read', async () => {
      await rejects(
        result('SELECT cc.user_read_credential($1,$2,$3,$4) AS result', [
          deviceOnly,
          1,
          customer,
          generation,
        ]),
        '42501',
      );
      const expected = await adminRow(
        'SELECT envelope FROM cc.google_credentials WHERE id=$1',
        [connection.credential_id],
      );
      const claim = await result(
        'SELECT cc.user_read_credential($1,$2,$3,$4) AS result',
        [reader, 1, customer, generation],
      );
      assert.equal(claim.customerId, customer);
      assert.equal(claim.generation, generation);
      assert.equal(claim.credentialId, connection.credential_id);
      assert.deepEqual(claim.envelope, expected.envelope);
      await rejects(
        result('SELECT cc.user_read_credential($1,$2,$3,$4) AS result', [
          reader,
          1,
          customer,
          generation + 1,
        ]),
        'P0001',
        'credential-changed',
      );
    });

    await check(
      'K8 the runtime role cannot read a credential table',
      async () => {
        await rejects(
          runtime.query('SELECT envelope FROM cc.google_credentials'),
          '42501',
        );
      },
    );

    await check(
      'K8 every gated function keeps PUBLIC and an outsider out',
      async () => {
        const functions = [
          [
            'cc.entity_job_reader(uuid,integer,text)',
            "SELECT * FROM cc.entity_job_reader($1,$2,'user')",
            [reader, 1],
          ],
          [
            'cc.visible_user_sync(uuid,integer,text)',
            'SELECT cc.visible_user_sync($1,$2,$3) AS result',
            [reader, 1, customer],
            false,
          ],
          [
            'cc.read_user_sync(uuid,integer)',
            'SELECT cc.read_user_sync($1,$2) AS result',
            [reader, 1],
          ],
          [
            'cc.user_attribute_categories_projection(text)',
            'SELECT cc.user_attribute_categories_projection($1) AS result',
            [customer],
            false,
          ],
          [
            'cc.read_user_attribute_categories(uuid,integer)',
            'SELECT cc.read_user_attribute_categories($1,$2) AS result',
            [reader, 1],
          ],
          [
            'cc.replace_user_attribute_categories(uuid,integer,text,jsonb,timestamptz)',
            'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
            [reader, 1, customer, '[]', '2026-01-01T00:00:00Z'],
          ],
          [
            'cc.user_read_credential(uuid,integer,text,integer)',
            'SELECT cc.user_read_credential($1,$2,$3,$4) AS result',
            [reader, 1, customer, generation],
          ],
        ];
        for (const [signature, , , executable = true] of functions) {
          const allowed = (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS allowed',
              [role, signature, 'EXECUTE'],
            )
          ).allowed;
          assert.equal(
            allowed,
            executable,
            executable
              ? `The runtime executes ${signature}.`
              : `The runtime cannot execute ${signature}.`,
          );
          // A null proacl carries the PostgreSQL default, which grants PUBLIC EXECUTE.
          const acl = await adminRow(
            `SELECT p.proacl IS NOT NULL AS acl_set,
              NOT EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
                WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS no_public_grant
             FROM pg_proc p WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(
            acl.acl_set,
            true,
            `${signature} carries an explicit ACL.`,
          );
          assert.equal(
            acl.no_public_grant,
            true,
            `PUBLIC cannot execute ${signature}.`,
          );
        }
        const name = `cc-k8-outsider-${randomUUID().slice(0, 8)}`;
        const admin = await connect('postgres', 'cc-app');
        let outsider;
        let failure;
        const cleanupFailures = [];
        try {
          await admin.query(
            `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          await admin.query(`GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`);
          await admin.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
          outsider = await connect(name, 'cc-app');
          for (const [signature, text, values] of functions) {
            const denied = await rejects(outsider.query(text, values), '42501');
            assert.match(
              denied.message,
              /permission denied for function/,
              `An unrelated role cannot execute ${signature}.`,
            );
          }
        } catch (error) {
          failure = error;
        } finally {
          // The grants on the database and schema block DROP ROLE, so the role loses them first.
          for (const step of [
            async () => {
              if (outsider !== undefined) await close(outsider);
            },
            async () => {
              const { rowCount } = await admin.query(
                'SELECT 1 FROM pg_roles WHERE rolname=$1',
                [name],
              );
              if (rowCount === 1) {
                await admin.query(
                  `REVOKE ALL ON DATABASE "cc-app" FROM "${name}"`,
                );
                await admin.query(`REVOKE ALL ON SCHEMA cc FROM "${name}"`);
              }
            },
            () => admin.query(`DROP ROLE IF EXISTS "${name}"`),
            async () => {
              const { rows } = await admin.query(
                'SELECT rolname FROM pg_roles WHERE rolname=$1',
                [name],
              );
              assert.deepEqual(
                rows,
                [],
                `The outsider role ${name} is absent.`,
              );
            },
            () => close(admin),
          ]) {
            try {
              await step();
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
        }
        if (failure !== undefined) {
          if (cleanupFailures.length)
            failure.message = `${failure.message} (cleanup failed: ${cleanupFailures
              .map((error) => error.message)
              .join('; ')})`;
          throw failure;
        }
        if (cleanupFailures.length) throw cleanupFailures[0];
      },
    );
  } finally {
    for (const id of principals) {
      await migrator.query(
        'DELETE FROM cc.application_grants WHERE principal_id=$1',
        [id],
      );
      await migrator.query(
        'DELETE FROM cc.application_principals WHERE id=$1',
        [id],
      );
    }
    for (const id of users)
      await migrator.query('DELETE FROM cc.users WHERE user_id=$1', [id]);
    await migrator.query(
      'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1',
      [customer],
    );
    await migrator.query(
      'DELETE FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    );
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }

  if (failures.length)
    throw new Error(
      `${failures.length} user API checks failed: ${failures.join(', ')}`,
    );
  return results;
}
