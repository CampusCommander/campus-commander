import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * Audit card 4: the entity-to-job index table, the append-only guard, and the definer writer
 * (audit design sections 2.1, 2.2, 2.3, 2.4, and section 11 card 4).
 *
 * The checks cover a repeated page, the terminal fence, the write-type refusal, input refusals,
 * the type, job, and run-subject columns, the category null identity rule, append-only writes for
 * the migration and runtime roles, the runtime table denial, the seven `audit_entity_type` rows, the
 * catalog shape, and a concurrent finalize behind an open writer page.
 */
export async function qualifyEntityJobIndex({
  runtime,
  migrator,
  connect,
  close,
}) {
  const results = [];
  const failures = [];
  const issuer = 'https://entity-job-index.example.org';
  const terminalStatuses = [
    'completed',
    'completed-with-errors',
    'failed',
    'needs-review',
    'cancelled',
  ];
  const fixtureEnvelope = {
    format: 1,
    keyId: 'fixture-key',
    iv: '0123456789abcdef',
    tag: '0123456789abcdefghijkl',
    ciphertext: 'Zml4dHVyZQ',
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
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
  const rejectCode = (promise, code, pattern) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      if (pattern) assert.match(error.message, pattern);
      return true;
    });

  const makePrincipal = async (label) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `entity-job-index-${label}-${id}`, `Entity index ${label}`],
    );
    return id;
  };
  const requester = await makePrincipal('requester');
  const subject = await makePrincipal('subject');
  const other = await makePrincipal('other');
  // The suite shares its connection, and a focused run creates one example.
  let connection = await adminRow(
    'SELECT customer_id,generation FROM cc.google_connection LIMIT 1',
  );
  if (!connection) {
    const customerId = 'C0entityjobindex';
    const credential = randomUUID();
    await admin(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,6001,$2,$3,$4,$5)`,
      [
        credential,
        customerId,
        JSON.stringify(fixtureEnvelope),
        '123456',
        'admin@example.org',
      ],
    );
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,
        confirmed_by,encryption_key_id)
       VALUES($1,$2,6001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        customerId,
        credential,
        JSON.stringify({
          customerId,
          primaryDomain: 'example.org',
          domains: [
            {
              name: 'example.org',
              primary: true,
              verified: true,
              aliases: [],
            },
          ],
        }),
        requester,
      ],
    );
    connection = { customer_id: customerId, generation: 6001 };
  }
  const customer = connection.customer_id;
  const generation = connection.generation;

  const makeJob = async (type) => {
    const jobId = randomUUID();
    const rows = await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
         requested_by,generation,target_count,batch_size,type,workflow,config_path,correlation_id)
       SELECT $1,cc.job_display_id(k.display_prefix,nextval(k.number_sequence)),$2,k.kind,
         CASE WHEN k.kind IN ('device-export','device-import') THEN 'rows' ELSE 'devices' END,
         k.entity_type,'accepted',$3,$4,5,2,k.type,'entity_index_test',$5,$6
       FROM cc.job_type_kinds k WHERE k.type=$7
       RETURNING job_id`,
      [
        jobId,
        customer,
        requester,
        generation,
        `${jobId}/jobConfig.json`,
        randomUUID(),
        type,
      ],
    );
    assert.equal(rows.length, 1, `job fixture type ${type}`);
    return jobId;
  };

  const makeExecution = async (
    jobId,
    {
      number = 1,
      status = 'queued',
      trigger = 'start',
      runSubject = subject,
    } = {},
  ) => {
    const executionId = randomUUID();
    const terminal = terminalStatuses.includes(status);
    const started = status !== 'queued';
    const cancelled = status === 'cancelled';
    const success =
      status === 'completed' || status === 'completed-with-errors' ? 1 : 0;
    const failure =
      status === 'completed-with-errors' || status === 'failed' ? 1 : 0;
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
         status,folder_path,started_at,finished_at,success_count,failure_count,
         cancel_requested_at,cancel_requested_by,run_subject)
       VALUES($1,$2,$3,$4,$5,$6,$7,
         CASE WHEN $8 THEN clock_timestamp() END,
         CASE WHEN $9 THEN clock_timestamp() END,$10,$11,
         CASE WHEN $12 THEN clock_timestamp() END,
         CASE WHEN $12 THEN $13::uuid END,$14::uuid)`,
      [
        executionId,
        jobId,
        number,
        trigger,
        `kestra-${randomUUID()}`,
        status,
        `${jobId}/${executionId}`,
        started,
        terminal,
        success,
        failure,
        cancelled,
        requester,
        runSubject,
      ],
    );
    return executionId;
  };

  const record = async (customerArg, executionId, rows, client = runtime) => {
    const answer = await client.query(
      'SELECT cc.record_entity_jobs($1,$2,$3::jsonb) AS inserted',
      [customerArg, executionId, rows === null ? null : JSON.stringify(rows)],
    );
    return answer.rows[0].inserted;
  };
  /** Sends raw JSON text so numeric representations such as 1.0 survive into jsonb. */
  const recordRaw = async (
    customerArg,
    executionId,
    rawRows,
    client = runtime,
  ) => {
    const answer = await client.query(
      'SELECT cc.record_entity_jobs($1,$2,$3::jsonb) AS inserted',
      [customerArg, executionId, rawRows],
    );
    return answer.rows[0].inserted;
  };
  const countRows = async (executionId) =>
    Number(
      (
        await adminRow(
          'SELECT count(*)::int AS count FROM cc.entity_job_index WHERE execution_id=$1',
          [executionId],
        )
      ).count,
    );
  const rowsFor = (executionId) =>
    admin(
      `SELECT customer_id,entity_type,item_key,entity_id,job_id,execution_id,batch,outcome,
         actor_id,recorded_at IS NOT NULL AS recorded
       FROM cc.entity_job_index WHERE execution_id=$1 ORDER BY item_key COLLATE "C"`,
      [executionId],
    );

  /** Teardown of audit card 3 ruling P4: keep the index rows and the rows they name. */
  async function finish() {
    // The test database is recreated each run, so no delete runs here.
    await Promise.resolve();
  }

  await check(
    'a page of rows inserts them and the same page again answers 0 and adds no row',
    async () => {
      const jobId = await makeJob('deviceUpdate');
      const executionId = await makeExecution(jobId);
      const page = [
        {
          itemKey: 'device-item-1',
          entityId: 'device-entity-1',
          outcome: 'succeeded',
          batch: 0,
        },
        {
          itemKey: 'device-item-2',
          entityId: 'device-entity-2',
          outcome: 'failed',
          batch: 1,
          actorId: other,
          jobId: other,
          entityType: 'user',
        },
        {
          itemKey: 'device-item-3',
          entityId: 'device-entity-3',
          outcome: 'succeeded',
          batch: null,
        },
      ];
      assert.equal(await record(customer, executionId, page), 3);
      assert.equal(await record(customer, executionId, page), 0);
      assert.equal(await countRows(executionId), 3);
      assert.deepEqual(await rowsFor(executionId), [
        {
          customer_id: customer,
          entity_type: 'device',
          item_key: 'device-item-1',
          entity_id: 'device-entity-1',
          job_id: jobId,
          execution_id: executionId,
          batch: 0,
          outcome: 'succeeded',
          actor_id: subject,
          recorded: true,
        },
        {
          customer_id: customer,
          entity_type: 'device',
          item_key: 'device-item-2',
          entity_id: 'device-entity-2',
          job_id: jobId,
          execution_id: executionId,
          batch: 1,
          outcome: 'failed',
          actor_id: subject,
          recorded: true,
        },
        {
          customer_id: customer,
          entity_type: 'device',
          item_key: 'device-item-3',
          entity_id: 'device-entity-3',
          job_id: jobId,
          execution_id: executionId,
          batch: null,
          outcome: 'succeeded',
          actor_id: subject,
          recorded: true,
        },
      ]);
    },
  );

  await check(
    'the writer stores each of the six outcomes, and a category without an ID takes each outcome except succeeded',
    async () => {
      const deviceExecution = await makeExecution(
        await makeJob('deviceUpdate'),
      );
      const categoryExecution = await makeExecution(
        await makeJob('userSchemaChange'),
      );
      const outcomes = [
        'cancelled',
        'expired',
        'failed',
        'skipped',
        'succeeded',
        'unknown',
      ];
      const rowOf = (outcome, entityId) => ({
        itemKey: `item-${outcome}`,
        entityId,
        outcome,
        batch: 0,
      });
      const storedOutcomes = async (executionId) =>
        (await rowsFor(executionId))
          .map((row) => [row.item_key, row.entity_id, row.outcome])
          .sort();
      assert.equal(
        await record(
          customer,
          deviceExecution,
          outcomes.map((outcome) => rowOf(outcome, `entity-${outcome}`)),
        ),
        6,
      );
      assert.deepEqual(
        await storedOutcomes(deviceExecution),
        outcomes.map((outcome) => [
          `item-${outcome}`,
          `entity-${outcome}`,
          outcome,
        ]),
      );
      const unresolved = outcomes.filter((outcome) => outcome !== 'succeeded');
      assert.equal(
        await record(
          customer,
          categoryExecution,
          unresolved.map((outcome) => rowOf(outcome, null)),
        ),
        5,
      );
      assert.deepEqual(
        await storedOutcomes(categoryExecution),
        unresolved.map((outcome) => [`item-${outcome}`, null, outcome]),
      );
      // A device always has an ID, so its row refuses a null ID with each outcome.
      for (const outcome of outcomes)
        await rejectCode(
          record(customer, deviceExecution, [
            { ...rowOf(outcome, null), itemKey: 'no-id' },
          ]),
          '22023',
          /invalid/,
        );
      assert.equal(await countRows(deviceExecution), 6);
    },
  );

  await check('a terminal execution answers 0 and adds no row', async () => {
    const jobId = await makeJob('deviceUpdate');
    let number = 0;
    for (const status of terminalStatuses) {
      number += 1;
      const executionId = await makeExecution(jobId, { number, status });
      assert.equal(
        await record(customer, executionId, [
          {
            itemKey: `terminal-${status}`,
            entityId: `terminal-${status}`,
            outcome: 'succeeded',
            batch: null,
          },
        ]),
        0,
        status,
      );
      assert.equal(await countRows(executionId), 0, status);
    }
  });

  await check('the writer refuses a sync type and an export type', async () => {
    for (const type of ['deviceFullSync', 'deviceExport']) {
      const jobId = await makeJob(type);
      const executionId = await makeExecution(jobId);
      await rejectCode(
        record(customer, executionId, [
          {
            itemKey: 'item-1',
            entityId: 'entity-1',
            outcome: 'succeeded',
            batch: null,
          },
        ]),
        '22023',
      );
      assert.equal(await countRows(executionId), 0, type);
    }
  });

  await check(
    'the writer refuses invalid input: null arguments, a non-array, 1,001 rows, another customer, a bad outcome, an empty itemKey, and a null entityId outside the category rule',
    async () => {
      const deviceJob = await makeJob('deviceUpdate');
      const deviceExecution = await makeExecution(deviceJob);
      const categoryJob = await makeJob('userSchemaChange');
      const categoryExecution = await makeExecution(categoryJob);
      const valid = {
        itemKey: 'item-1',
        entityId: 'entity-1',
        outcome: 'succeeded',
        batch: 0,
      };
      await rejectCode(
        record(null, deviceExecution, [valid]),
        '22023',
        /invalid/,
      );
      await rejectCode(record(customer, null, [valid]), '22023', /invalid/);
      await rejectCode(
        record(customer, deviceExecution, null),
        '22023',
        /invalid/,
      );
      await rejectCode(
        record(customer, deviceExecution, { itemKey: 'item-1' }),
        '22023',
        /invalid/,
      );
      await rejectCode(
        record(
          customer,
          deviceExecution,
          Array.from({ length: 1001 }, (_, index) => ({
            itemKey: `item-${index}`,
            entityId: `entity-${index}`,
            outcome: 'succeeded',
            batch: null,
          })),
        ),
        '22023',
        /invalid/,
      );
      await rejectCode(
        record('C0othercustomerexecution', deviceExecution, [valid]),
        '22023',
        /^The execution does not exist\.$/,
      );
      await rejectCode(
        record(customer, randomUUID(), [valid]),
        '22023',
        /^The execution does not exist\.$/,
      );
      for (const rows of [
        [{ ...valid, outcome: 'pending' }],
        [{ ...valid, outcome: null }],
        [{ ...valid, itemKey: '' }],
        [{ ...valid, itemKey: 'k'.repeat(201) }],
        [{ ...valid, entityId: null }],
        [{ ...valid, entityId: null, outcome: 'failed' }],
        [{ ...valid, entityId: '' }],
        [{ ...valid, entityId: 'e'.repeat(201) }],
        [{ ...valid, batch: -1 }],
        [{ ...valid, batch: 1.5 }],
        [{ ...valid, batch: '1' }],
        [
          {
            itemKey: 'item-1',
            entityId: 'entity-1',
            outcome: 'succeeded',
          },
        ],
        [null],
        ['item'],
      ])
        await rejectCode(
          record(customer, deviceExecution, rows),
          '22023',
          /invalid/,
        );
      await rejectCode(
        record(customer, categoryExecution, [
          { ...valid, entityId: null, outcome: 'succeeded' },
        ]),
        '22023',
        /invalid/,
      );
      assert.equal(await countRows(deviceExecution), 0);
      assert.equal(await countRows(categoryExecution), 0);
    },
  );

  await check(
    'raw JSON integral batch representations insert and replay, while fractions, negatives, out-of-range values, and wrong JSON types refuse with 22023',
    async () => {
      const jobId = await makeJob('deviceUpdate');
      const executionId = await makeExecution(jobId);
      const rawPage =
        '[{"itemKey":"raw-zero","entityId":"raw-entity-0","outcome":"succeeded","batch":0.0},' +
        '{"itemKey":"raw-one","entityId":"raw-entity-1","outcome":"succeeded","batch":1.0},' +
        '{"itemKey":"raw-max","entityId":"raw-entity-2","outcome":"failed","batch":2147483647.0},' +
        '{"itemKey":"raw-exponent","entityId":"raw-entity-3","outcome":"succeeded","batch":10e-1},' +
        '{"itemKey":"raw-null","entityId":"raw-entity-4","outcome":"succeeded","batch":null}]';
      assert.equal(await recordRaw(customer, executionId, rawPage), 5);
      assert.equal(await recordRaw(customer, executionId, rawPage), 0);
      const stored = await rowsFor(executionId);
      assert.deepEqual(
        stored.map(({ item_key, batch, outcome }) => ({
          item_key,
          batch,
          outcome,
        })),
        [
          { item_key: 'raw-exponent', batch: 1, outcome: 'succeeded' },
          { item_key: 'raw-max', batch: 2147483647, outcome: 'failed' },
          { item_key: 'raw-null', batch: null, outcome: 'succeeded' },
          { item_key: 'raw-one', batch: 1, outcome: 'succeeded' },
          { item_key: 'raw-zero', batch: 0, outcome: 'succeeded' },
        ],
      );
      for (const rawRows of [
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":1.5}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":0.25}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":-1}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":-1.0}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":2147483648}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":2147483647.5}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":1e10}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":"1"}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":true}]',
        '[{"itemKey":"k","entityId":"e","outcome":"succeeded","batch":{}}]',
      ])
        await rejectCode(
          recordRaw(customer, executionId, rawRows),
          '22023',
          /invalid/,
        );
      assert.equal(await countRows(executionId), 5);
      assert.deepEqual(await rowsFor(executionId), stored);
    },
  );

  await check(
    'each row holds the type entity_type, the execution job_id, and the actor_id of run_subject; a system run holds a null actor_id',
    async () => {
      for (const [type, entityType] of [
        ['deviceUpdate', 'device'],
        ['deviceStatus', 'device'],
        ['deviceCommand', 'device'],
        ['deviceImportApply', 'device'],
        ['userSchemaChange', 'userCategory'],
        ['userAttributeUpdate', 'user'],
      ]) {
        const jobId = await makeJob(type);
        const executionId = await makeExecution(jobId);
        assert.equal(
          await record(customer, executionId, [
            {
              itemKey: `${type}-item`,
              entityId: `${type}-entity`,
              outcome: 'succeeded',
              batch: 0,
            },
          ]),
          1,
          type,
        );
        const rows = await rowsFor(executionId);
        assert.equal(rows.length, 1, type);
        assert.equal(rows[0].entity_type, entityType, type);
        assert.equal(rows[0].job_id, jobId, type);
        assert.equal(rows[0].execution_id, executionId, type);
        assert.equal(rows[0].actor_id, subject, type);
      }
      const systemJob = await makeJob('deviceUpdate');
      const systemExecution = await makeExecution(systemJob, {
        trigger: 'schedule',
        runSubject: null,
      });
      assert.equal(
        await record(customer, systemExecution, [
          {
            itemKey: 'system-item',
            entityId: 'system-entity',
            outcome: 'succeeded',
            batch: null,
          },
        ]),
        1,
      );
      const [row] = await rowsFor(systemExecution);
      assert.equal(row.actor_id, null);
      assert.equal(row.entity_type, 'device');
      assert.equal(row.job_id, systemJob);
    },
  );

  await check(
    'a userSchemaChange failure with a null entityId inserts',
    async () => {
      const jobId = await makeJob('userSchemaChange');
      const executionId = await makeExecution(jobId);
      assert.equal(
        await record(customer, executionId, [
          {
            itemKey: 'Category One',
            entityId: null,
            outcome: 'failed',
            batch: null,
          },
          {
            itemKey: 'schema-123',
            entityId: 'schema-123',
            outcome: 'succeeded',
            batch: 0,
          },
        ]),
        2,
      );
      const stored = await rowsFor(executionId);
      assert.equal(stored.length, 2);
      const failed = stored.find((row) => row.item_key === 'Category One');
      assert.equal(failed.entity_id, null);
      assert.equal(failed.outcome, 'failed');
      assert.equal(failed.entity_type, 'userCategory');
      assert.equal(failed.job_id, jobId);
      assert.equal(failed.actor_id, subject);
      const succeeded = stored.find((row) => row.item_key === 'schema-123');
      assert.equal(succeeded.entity_id, 'schema-123');
      assert.equal(succeeded.outcome, 'succeeded');
      assert.equal(succeeded.entity_type, 'userCategory');
    },
  );

  await check(
    'UPDATE, DELETE, and TRUNCATE raise, also for the migration role',
    async () => {
      const jobId = await makeJob('deviceUpdate');
      const executionId = await makeExecution(jobId);
      assert.equal(
        await record(customer, executionId, [
          {
            itemKey: 'append-item',
            entityId: 'append-entity',
            outcome: 'succeeded',
            batch: 0,
          },
        ]),
        1,
      );
      const before = await rowsFor(executionId);
      await rejectCode(
        admin(
          "UPDATE cc.entity_job_index SET outcome='failed' WHERE execution_id=$1",
          [executionId],
        ),
        '22023',
        /append-only/,
      );
      await rejectCode(
        admin('DELETE FROM cc.entity_job_index WHERE execution_id=$1', [
          executionId,
        ]),
        '22023',
        /append-only/,
      );
      await rejectCode(
        admin('TRUNCATE cc.entity_job_index'),
        '22023',
        /append-only/,
      );
      assert.deepEqual(await rowsFor(executionId), before);
    },
  );

  await check(
    'the runtime role gets permission denied for a direct SELECT and INSERT, and the writer works for it',
    async () => {
      const jobId = await makeJob('deviceUpdate');
      const executionId = await makeExecution(jobId);
      const denied = (error) =>
        error.code === '42501' && /permission denied/.test(error.message);
      await assert.rejects(
        runtime.query('SELECT * FROM cc.entity_job_index LIMIT 1'),
        denied,
      );
      await assert.rejects(
        runtime.query(
          `INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,
             execution_id,outcome,actor_id)
           VALUES($1,'device','denied-item','denied-entity',$2,$3,'succeeded',$4)`,
          [customer, jobId, executionId, subject],
        ),
        denied,
      );
      await assert.rejects(
        runtime.query(
          "UPDATE cc.entity_job_index SET outcome='failed' WHERE execution_id=$1",
          [executionId],
        ),
        denied,
      );
      await assert.rejects(
        runtime.query('DELETE FROM cc.entity_job_index WHERE execution_id=$1', [
          executionId,
        ]),
        denied,
      );
      await assert.rejects(
        runtime.query('TRUNCATE cc.entity_job_index'),
        denied,
      );
      assert.equal(
        await record(customer, executionId, [
          {
            itemKey: 'runtime-item',
            entityId: 'runtime-entity',
            outcome: 'succeeded',
            batch: null,
          },
        ]),
        1,
      );
      assert.equal(await countRows(executionId), 1);
      const stored = await rowsFor(executionId);
      assert.deepEqual(
        stored.map(({ item_key, entity_id, outcome, job_id, actor_id }) => ({
          item_key,
          entity_id,
          outcome,
          job_id,
          actor_id,
        })),
        [
          {
            item_key: 'runtime-item',
            entity_id: 'runtime-entity',
            outcome: 'succeeded',
            job_id: jobId,
            actor_id: subject,
          },
        ],
      );
    },
  );

  await check(
    'the nine rows of cc.job_type_kinds hold their audit_entity_type and every other row holds null',
    async () => {
      const rows = await admin(
        'SELECT type,audit_entity_type FROM cc.job_type_kinds ORDER BY type',
      );
      assert.deepEqual(
        rows.filter((row) => row.audit_entity_type !== null),
        [
          { type: 'deviceCommand', audit_entity_type: 'device' },
          { type: 'deviceImportApply', audit_entity_type: 'device' },
          { type: 'deviceStatus', audit_entity_type: 'device' },
          { type: 'deviceUpdate', audit_entity_type: 'device' },
          { type: 'userAccountAction', audit_entity_type: 'user' },
          { type: 'userAttributeUpdate', audit_entity_type: 'user' },
          { type: 'userImportApply', audit_entity_type: 'user' },
          { type: 'userPasswordReset', audit_entity_type: 'user' },
          { type: 'userSchemaChange', audit_entity_type: 'userCategory' },
        ],
      );
      const expected = new Set([
        'deviceCommand',
        'deviceImportApply',
        'deviceStatus',
        'deviceUpdate',
        'userAccountAction',
        'userAttributeUpdate',
        'userImportApply',
        'userPasswordReset',
        'userSchemaChange',
      ]);
      for (const row of rows) {
        if (!expected.has(row.type))
          assert.equal(row.audit_entity_type, null, row.type);
      }
    },
  );

  await check(
    'the entity job index table, its checks, indexes, triggers, writer security, and grants match the design',
    async () => {
      const columns = await admin(
        `SELECT column_name,data_type,is_nullable,column_default
         FROM information_schema.columns WHERE table_schema='cc' AND table_name='entity_job_index'
         ORDER BY ordinal_position`,
      );
      assert.deepEqual(
        columns.map(({ column_name, data_type, is_nullable }) => ({
          column_name,
          data_type,
          is_nullable,
        })),
        [
          {
            column_name: 'customer_id',
            data_type: 'text',
            is_nullable: 'NO',
          },
          {
            column_name: 'entity_type',
            data_type: 'text',
            is_nullable: 'NO',
          },
          { column_name: 'item_key', data_type: 'text', is_nullable: 'NO' },
          { column_name: 'entity_id', data_type: 'text', is_nullable: 'YES' },
          { column_name: 'job_id', data_type: 'uuid', is_nullable: 'NO' },
          {
            column_name: 'execution_id',
            data_type: 'uuid',
            is_nullable: 'NO',
          },
          { column_name: 'batch', data_type: 'integer', is_nullable: 'YES' },
          { column_name: 'outcome', data_type: 'text', is_nullable: 'NO' },
          {
            column_name: 'recorded_at',
            data_type: 'timestamp with time zone',
            is_nullable: 'NO',
          },
          { column_name: 'actor_id', data_type: 'uuid', is_nullable: 'YES' },
        ],
      );
      assert.match(
        columns.find((column) => column.column_name === 'recorded_at')
          .column_default,
        /^clock_timestamp\(\)$/,
      );
      const primaryKey = await admin(
        `SELECT a.attname FROM pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,ordinal)
         JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
         WHERE c.conrelid='cc.entity_job_index'::regclass AND c.contype='p'
         ORDER BY k.ordinal`,
      );
      assert.deepEqual(
        primaryKey.map((row) => row.attname),
        ['execution_id', 'item_key'],
      );
      const foreignKeys = await admin(
        `SELECT a.attname AS column_name, f.relname AS ref_table, fa.attname AS ref_column
         FROM pg_constraint c
         JOIN pg_class f ON f.oid=c.confrelid
         JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
         JOIN pg_attribute fa ON fa.attrelid=c.confrelid AND fa.attnum=c.confkey[1]
         WHERE c.conrelid='cc.entity_job_index'::regclass AND c.contype='f'
         ORDER BY a.attname`,
      );
      assert.deepEqual(foreignKeys, [
        {
          column_name: 'actor_id',
          ref_table: 'application_principals',
          ref_column: 'id',
        },
        {
          column_name: 'customer_id',
          ref_table: 'google_connection',
          ref_column: 'customer_id',
        },
        {
          column_name: 'execution_id',
          ref_table: 'job_executions',
          ref_column: 'execution_id',
        },
        { column_name: 'job_id', ref_table: 'jobs', ref_column: 'job_id' },
      ]);
      const checks = (
        await admin(
          `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
           WHERE conrelid='cc.entity_job_index'::regclass AND contype='c'`,
        )
      ).map((row) => row.definition);
      assert.ok(
        checks.some(
          (definition) =>
            /entity_type/.test(definition) &&
            /'device'/.test(definition) &&
            /'user'/.test(definition) &&
            /'userCategory'/.test(definition),
        ),
        'entity_type check',
      );
      assert.ok(
        checks.some(
          (definition) =>
            /entity_id IS NOT NULL/.test(definition) &&
            /entity_type\s*=\s*'userCategory'/.test(definition) &&
            /outcome\s*<>\s*'succeeded'/.test(definition),
        ),
        'entity identity check',
      );
      assert.ok(
        checks.some(
          (definition) =>
            /\bitem_key\b/.test(definition) && /200/.test(definition),
        ),
        'item_key length check',
      );
      assert.ok(
        checks.some(
          (definition) =>
            /\bentity_id\b/.test(definition) && /200/.test(definition),
        ),
        'entity_id length check',
      );
      assert.ok(
        checks.some(
          (definition) =>
            /\bbatch\b/.test(definition) && />=\s*0/.test(definition),
        ),
        'batch check',
      );
      assert.ok(
        checks.some(
          (definition) =>
            /\boutcome\b/.test(definition) &&
            [
              'succeeded',
              'failed',
              'cancelled',
              'unknown',
              'expired',
              'skipped',
            ].every((outcome) => definition.includes(`'${outcome}'`)),
        ),
        'outcome check',
      );
      const indexes = await admin(
        `SELECT indexdef FROM pg_indexes
         WHERE schemaname='cc' AND tablename='entity_job_index'`,
      );
      assert.equal(indexes.length, 4);
      const definitions = indexes.map((row) => row.indexdef);
      for (const expected of [
        /USING btree \(execution_id, item_key\)/,
        /USING btree \(job_id, item_key\)/,
        /USING btree \(customer_id, entity_type, entity_id, recorded_at DESC, execution_id DESC\)/,
        /USING btree \(customer_id, entity_type, recorded_at DESC, execution_id DESC\)/,
      ])
        assert.ok(
          definitions.some((definition) => expected.test(definition)),
          String(expected),
        );
      const triggers = await admin(
        `SELECT tgname,pg_get_triggerdef(oid) AS definition FROM pg_trigger
         WHERE tgrelid='cc.entity_job_index'::regclass AND NOT tgisinternal
         ORDER BY tgname`,
      );
      assert.equal(triggers.length, 2);
      assert.ok(
        triggers.some((trigger) =>
          /BEFORE (DELETE OR UPDATE|UPDATE OR DELETE) ON cc\.entity_job_index FOR EACH ROW EXECUTE FUNCTION cc\.refuse_audit_change\(\)/.test(
            trigger.definition,
          ),
        ),
        'row trigger',
      );
      assert.ok(
        triggers.some((trigger) =>
          /BEFORE TRUNCATE ON cc\.entity_job_index FOR EACH STATEMENT EXECUTE FUNCTION cc\.refuse_audit_change\(\)/.test(
            trigger.definition,
          ),
        ),
        'truncate trigger',
      );
      for (const privilege of [
        'SELECT',
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
        'REFERENCES',
        'TRIGGER',
      ])
        assert.equal(
          (
            await adminRow('SELECT has_table_privilege($1,$2,$3) AS held', [
              'cc-app',
              'cc.entity_job_index',
              privilege,
            ])
          ).held,
          false,
          `cc-app ${privilege}`,
        );
      assert.equal(
        (
          await adminRow(
            `SELECT EXISTS(SELECT 1 FROM pg_class c,
               aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
               WHERE c.oid='cc.entity_job_index'::regclass AND a.grantee=0) AS granted`,
          )
        ).granted,
        false,
      );
      const writer = await adminRow(
        `SELECT p.prosecdef AS definer,
           EXISTS(SELECT 1 FROM unnest(p.proconfig) c
             WHERE c IN ('search_path=pg_catalog, cc','search_path=pg_catalog,cc')) AS fixed,
           has_function_privilege('cc-app',$1,'EXECUTE') AS runtime_execute,
           p.proacl IS NOT NULL AND NOT EXISTS(
             SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) AS public_revoked,
           NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a
             WHERE a.grantee<>0 AND a.grantee<>p.proowner
               AND pg_get_userbyid(a.grantee)<>'cc-app') AS runtime_only
         FROM pg_proc p WHERE p.oid=$1::regprocedure`,
        ['cc.record_entity_jobs(text,uuid,jsonb)'],
      );
      assert.equal(writer.definer, true);
      assert.equal(writer.fixed, true);
      assert.equal(writer.runtime_execute, true);
      assert.equal(writer.public_revoked, true);
      assert.equal(writer.runtime_only, true);
    },
  );

  await check(
    'a concurrent finalize waits for an open writer page and finishes after the writer commits',
    async () => {
      const jobId = await makeJob('deviceUpdate');
      const executionId = await makeExecution(jobId, { status: 'running' });
      const writer = await connect('cc-app', 'cc-app');
      const finalizer = await connect('cc-app', 'cc-app');
      const page = [
        {
          itemKey: 'page-item-1',
          entityId: 'page-entity-1',
          outcome: 'succeeded',
          batch: 0,
        },
        {
          itemKey: 'page-item-2',
          entityId: 'page-entity-2',
          outcome: 'failed',
          batch: 1,
        },
      ];
      let inTransaction = false;
      let pending = null;
      try {
        const writerPid = Number(
          (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
        );
        await writer.query('BEGIN');
        inTransaction = true;
        assert.equal(await record(customer, executionId, page, writer), 2);
        pending = finalizer.query(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, executionId, 'completed', 2, 0, null],
        );
        pending.catch(() => undefined);
        let blocked = false;
        for (let attempt = 0; attempt < 200 && !blocked; attempt++) {
          blocked = (
            await migrator.query(
              `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
                 WHERE a.datname=current_database()
                   AND $1::int=ANY(pg_blocking_pids(a.pid))) AS blocked`,
              [writerPid],
            )
          ).rows[0].blocked;
          if (!blocked) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(
          blocked,
          true,
          'the finalizer waits for the open writer page',
        );
        await writer.query('COMMIT');
        inTransaction = false;
        const finalized = (await pending).rows[0].result;
        assert.equal(finalized.outcome, 'done');
        assert.equal(finalized.status, 'completed');
        assert.equal(
          (
            await adminRow(
              'SELECT status FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            )
          ).status,
          'completed',
        );
        assert.equal(await countRows(executionId), 2);
        assert.equal(await record(customer, executionId, page), 0);
        assert.equal(await countRows(executionId), 2);
      } finally {
        if (inTransaction)
          await writer.query('ROLLBACK').catch(() => undefined);
        await pending?.catch(() => undefined);
        await close(finalizer);
        await close(writer);
      }
    },
  );

  await finish();
  if (failures.length > 0)
    throw new Error(`Entity job index checks failed: ${failures.join(' | ')}`);
  return results;
}
