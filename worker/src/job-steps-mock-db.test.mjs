/**
 * The step endpoint frame of the job execution design (slice 4) against a real PostgreSQL in
 * Docker and a real temporary job root. One echo run goes over HTTP through `begin`, `split`,
 * both batched steps of every batch, and `finalize`. The other cases prove the retry, resume,
 * cancel, conflict, attempt fence, and errors-branch rules on the same database.
 *
 * Docker and the qualified image in `deployment/postgres/qualification.json` are required.
 * Run the file inside `nx run worker:test`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import {
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  resultsPath,
} from '@campus/job-files';
import {
  loadMigrations,
  migrate,
  provision,
} from '../../deployment/postgres/index.mjs';
import { handleJobStepDispatch } from './dispatch.ts';
import { exportJobTypes } from './device-export-steps.ts';
import { JobStepError, JobStepFrame } from './job-steps.ts';
import {
  createEchoJobType,
  echoItem,
  echoJobConfig,
} from './job-step-echo.fixture.ts';

const qualification = JSON.parse(
  await readFile(
    new URL('../../deployment/postgres/qualification.json', import.meta.url),
    'utf8',
  ),
);

const dispatchSecret = randomUUID() + randomUUID();
const customerId = 'C0jobstepfixture';
const terminalStatuses = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

let container;
let volumes = [];
let port;
let secret;
let admin;
let migrator;
let runtime;
let store;
let folder;
let server;
let baseUrl;
let principal;
let runStep = async () => {
  throw new JobStepError(503, 'job-step-unavailable');
};
let display = 900000;

const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const dockerHas = (object, name) => {
  try {
    return docker(object, 'inspect', name) !== '';
  } catch {
    return false;
  }
};

const mountedVolumes = (name) =>
  docker(
    'inspect',
    '--format',
    '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
    name,
  )
    .split('\n')
    .filter(Boolean);

async function connectAdmin() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const client = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
      ['password']: secret,
      connectionTimeoutMillis: 1_000,
    });
    try {
      await client.connect();
      return client;
    } catch {
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error('The synthetic PostgreSQL did not start.');
}

const one = async (sql, values) => (await migrator.query(sql, values)).rows[0];

before(async () => {
  secret = randomUUID() + randomUUID();
  container = `cc-steps-${randomUUID().slice(0, 8)}`;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--label',
    'campus-commander.test=CC-JOB-STEPS',
    '--label',
    `cc.card=${process.env.HERMES_KANBAN_TASK ?? 'cc-card-unset'}`,
    '-e',
    ['POSTGRES_PASSWORD', secret].join('='),
    '-p',
    '127.0.0.1::5432',
    qualification.image,
  );
  volumes = mountedVolumes(container);
  port = Number(docker('port', container, '5432/tcp').split(':').at(-1));
  admin = await connectAdmin();
  const credentials = Object.fromEntries([
    ['password', secret],
    ['migrationPassword', secret],
  ]);
  await provision(admin, {
    application: {
      database: 'cc-app',
      role: 'cc-app',
      migrationRole: 'cc-migrator',
      ...credentials,
    },
    kestra: { database: 'cc-kestra', role: 'cc-kestra', ...credentials },
  });
  await admin.end();
  migrator = new pg.Pool({
    host: '127.0.0.1',
    port,
    user: 'cc-migrator',
    database: 'cc-app',
    ['password']: secret,
    max: 4,
  });
  await migrate(migrator, {
    runtimeRole: 'cc-app',
    migrations: await loadMigrations(),
  });
  runtime = new pg.Pool({
    host: '127.0.0.1',
    port,
    user: 'cc-app',
    database: 'cc-app',
    ['password']: secret,
    max: 4,
    // The production pool deadlines (`worker/src/google-connection.ts`): the claim fence must
    // survive an awaited publication under the same idle deadline that the worker sets.
    query_timeout: 5_000,
    statement_timeout: 5_000,
    idle_in_transaction_session_timeout: 5_000,
  });
  const credentialId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
     VALUES($1,1,$2,NULL,'1234567890','admin@example.org')`,
    [credentialId, customerId],
  );
  principal = randomUUID();
  await migrator.query(
    `INSERT INTO cc.application_principals(id,issuer,subject,display_name)
     VALUES($1,'job-steps-fixture',$2,'Job steps fixture')`,
    [principal, principal],
  );
  // FX-6: begin rechecks the confirm-route grants of a device write job. The echo update
  // fixture uses action `annotated-location` and the reboot command fixture uses `reboot`, so
  // the shared requester holds devices:read, devices:bulk-actions, devices:write, and
  // devices:commands at platform scope.
  await migrator.query(
    `INSERT INTO cc.application_grants(principal_id,action,scope)
     SELECT $1,action,'{"kind":"platform"}'::jsonb
     FROM unnest(ARRAY['devices:read','devices:bulk-actions','devices:write',
       'devices:commands']) AS action`,
    [principal],
  );
  await migrator.query(
    `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,
      confirmed_by,encryption_key_id)
     VALUES($1,$2,1,$3,clock_timestamp(),$4,'fixture-key')`,
    [
      customerId,
      credentialId,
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
      principal,
    ],
  );
  folder = await mkdtemp(join(tmpdir(), 'cc-job-steps-db-'));
  store = await createJobFileStore({ location: folder });
  server = createServer((request, response) => {
    void handleJobStepDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: AbortSignal.timeout(120_000) },
      { run: (input, signal) => runStep(input, signal) },
    ).then((handled) => {
      if (!handled) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'not-found' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await runtime?.end().catch(() => undefined);
  await migrator?.end().catch(() => undefined);
  if (folder) await rm(folder, { recursive: true, force: true });
  removeFixture();
});

function removeFixture() {
  if (!container) return;
  if (dockerHas('container', container)) docker('rm', '--force', container);
  for (const volume of volumes) {
    if (dockerHas('volume', volume)) docker('volume', 'rm', volume);
  }
  assert.deepEqual(
    volumes.filter((volume) => dockerHas('volume', volume)),
    [],
    'the fixture leaves no anonymous volume behind',
  );
  assert.equal(
    dockerHas('container', container),
    false,
    'the fixture leaves no container behind',
  );
}

/** One step body of the flow. Kestra passes identities only (design 6.1). */
async function post(body) {
  const answer = await fetch(`${baseUrl}/dispatch/job-step`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${dispatchSecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: answer.status, body: await answer.json() };
}

/**
 * The pool surface of the frame. The claim fence stays open through the canonical write, so a
 * higher attempt waits on the publication transaction (R3).
 */
function frameDatabase(pool, onTransaction) {
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await onTransaction?.(client);
        const answer = await work({
          query: (text, values) => client.query(text, values),
        });
        await client.query('COMMIT');
        return answer;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * A frame database whose transactions roll back after they run (review round 1, R3). The file
 * writes inside them stay on disk while the row writes are lost, as a lost commit leaves them.
 */
function rolledBackDatabase(pool) {
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const answer = await work({
          query: (text, values) => client.query(text, values),
        });
        await client.query('ROLLBACK');
        return answer;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * A frame database whose first `cc.record_job_execution_poll_round` statement fails inside its
 * transaction (jobs fix FX-3, review round 1 R1). The round file written before the statement stays
 * on disk while the transaction rolls back, as a refused count statement leaves them.
 */
function refuseFirstRecordDatabase(pool) {
  let refused = false;
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const answer = await work({
          query: async (text, values) => {
            if (
              !refused &&
              typeof text === 'string' &&
              text.includes('cc.record_job_execution_poll_round')
            ) {
              refused = true;
              throw new Error('The poll round count statement was refused.');
            }
            return await client.query(text, values);
          },
        });
        await client.query('COMMIT');
        return answer;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/** The identity of one fixture job, with its own echo registry and spy. */
async function createJob(over = {}) {
  const jobId = randomUUID();
  const correlationId = randomUUID();
  const items = over.items ?? [
    echoItem(1),
    echoItem(2),
    echoItem(3),
    echoItem(4),
    echoItem(5),
  ];
  const batchSize = over.batchSize ?? 2;
  const roundSize = over.roundSize ?? 2;
  display += 1;
  await migrator.query(
    `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
      generation,correlation_id,target_count,batch_size,type,workflow,config_path,action)
     VALUES($1,$2,$3,'device-update',$4,'accepted',$5,1,$6,$7,$8,'deviceUpdate','test-echo',$9,
       'annotated-location')`,
    [
      jobId,
      `UPD-${display}`,
      customerId,
      items.length === 0 ? 'all-devices' : 'devices',
      principal,
      correlationId,
      items.length === 0 ? null : items.length,
      batchSize,
      `${jobId}/jobConfig.json`,
    ],
  );
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    echoJobConfig({
      jobId,
      customerId,
      batchSize,
      roundSize,
      items,
      correlationId,
    }),
    1_000_000,
  );
  const spy = {
    sent: [],
    applied: [],
    roundCalls: 0,
    afterRound: over.afterRound,
  };
  const base = createEchoJobType(spy);
  // The overlapping-attempt regressions hold `apply` until the test releases an attempt. A verify
  // case supplies its own definition around the same spy (review round 1 R5).
  const definition = over.definition
    ? over.definition(base, spy)
    : over.cacheApply
      ? {
          ...base,
          handlers: {
            ...base.handlers,
            updateEntityCache: {
              input: 'updateApiData',
              apply: over.cacheApply,
            },
          },
        }
      : base;
  const frame = new JobStepFrame({
    database: over.database ?? frameDatabase(runtime),
    store: over.store ?? store,
    types: new Map([['deviceUpdate', definition]]),
  });
  runStep = (input, signal) => frame.run(input, signal);
  return {
    jobId,
    customerId,
    correlationId,
    items,
    ids: items.map((item) => Object.keys(item)[0]),
    spy,
    frame,
    identity: { customerId, jobId, correlationId },
  };
}

async function beginJob(job) {
  const answer = await post({
    step: 'begin',
    ...job.identity,
    kestraExecutionId: `kestra-${randomUUID()}`,
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
}

async function splitJob(job, executionId) {
  return await post({ step: 'split', ...job.identity, executionId });
}

async function batchOf(job, executionId, step, batch, attempt = 0) {
  return await post({
    step,
    ...job.identity,
    executionId,
    batch,
    attempt,
  });
}

async function finalizeJob(job, executionId, failed = false) {
  return await post({
    step: 'finalize',
    ...job.identity,
    executionId,
    ...(failed ? { failed: true } : {}),
  });
}

/** Settle every issued command of one poll round (review round 1, R3 cases). */
function settleCommands(state) {
  return {
    success: [
      ...state.success,
      ...(state.issued ?? []).map((entry) => {
        const id = Object.keys(entry)[0];
        return { [id]: { commandState: 'executed' } };
      }),
    ],
    failure: state.failure,
  };
}

/** The poll batch row of one command job (review round 1, R3 cases). */
async function pollRow(executionId, batch = 0) {
  return await one(
    'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=$3',
    [executionId, 'pollCommands', batch],
  );
}

/** One poll round of one command job (review round 1, R3 cases). */
async function pollOf(job, executionId, round, attempt) {
  return await post({
    step: 'pollCommands',
    ...job.identity,
    executionId,
    round,
    attempt,
  });
}

/** The revision, the publication count, and the publication rows of one job. */
async function jobState(jobId) {
  const job = await one(
    'SELECT revision::int AS revision FROM cc.jobs WHERE job_id=$1',
    [jobId],
  );
  const publications = await migrator.query(
    'SELECT device_ids,removed_ids,status_changed FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id',
    [jobId],
  );
  return { revision: Number(job.revision), publications: publications.rows };
}

async function executionRow(executionId) {
  return await one('SELECT * FROM cc.job_executions WHERE execution_id=$1', [
    executionId,
  ]);
}

/** The six stored counts of one execution row or batch row. */
function resultCounts(row) {
  return {
    success: row.success_count,
    failure: row.failure_count,
    skipped: row.skipped_count,
    cancelled: row.cancelled_count,
    unknown: row.unknown_count,
    expired: row.expired_count,
  };
}

async function stepRows(executionId) {
  return (
    await migrator.query(
      'SELECT * FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY position',
      [executionId],
    )
  ).rows;
}

async function batchRows(executionId) {
  return (
    await migrator.query(
      'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 ORDER BY step_name,batch',
      [executionId],
    )
  ).rows;
}

/** Run every batch of both batched steps of one execution. */
async function runBatches(job, executionId, batches) {
  for (const batch of batches) {
    const data = await batchOf(job, executionId, 'updateApiData', batch);
    assert.equal(data.status, 200, JSON.stringify(data.body));
    const cache = await batchOf(job, executionId, 'updateEntityCache', batch);
    assert.equal(cache.status, 200, JSON.stringify(cache.body));
  }
}

test(
  'the echo run writes the files, the state, the revision, and the outbox',
  { timeout: 180_000 },
  async () => {
    const job = await createJob({ batchSize: 2, roundSize: 2 });
    const before = await jobState(job.jobId);
    const begin = await beginJob(job);
    assert.deepEqual(Object.keys(begin).sort(), [
      'before',
      'executionId',
      'head',
      'number',
    ]);
    assert.equal(begin.number, 1);
    const executionId = begin.executionId;
    assert.equal(
      (await jobState(job.jobId)).publications.length,
      1,
      'begin adds one publication',
    );
    const split = await splitJob(job, executionId);
    assert.deepEqual(split.body, {
      batches: [0, 1, 2],
      steps: ['updateApiData', 'updateEntityCache'],
      tail: [],
      after: [],
    });
    assert.equal(
      (await jobState(job.jobId)).publications.length,
      3,
      'split adds one per step',
    );
    await runBatches(job, executionId, split.body.batches);
    assert.deepEqual(job.spy.sent, job.ids, 'every item sent once');
    assert.deepEqual(job.spy.applied, job.ids, 'every item applied once');
    const final = await finalizeJob(job, executionId);
    assert.deepEqual(final.body, {
      status: 'completed',
      successCount: 5,
      failureCount: 0,
    });

    const file = JSON.parse(
      await readFile(
        join(folder, 'jobs', resultsPath(job.jobId, executionId)),
        'utf8',
      ),
    );
    assert.deepEqual(Object.keys(file), [
      'jobId',
      'executionId',
      'status',
      'startedAt',
      'finishedAt',
      'success',
      'failure',
    ]);
    assert.equal(file.status, 'completed');
    assert.equal(file.success.length, 5);
    assert.deepEqual(file.failure, []);
    assert.match(
      file.startedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    assert.match(
      file.finishedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );

    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'completed');
    assert.equal(execution.success_count, 5);
    assert.equal(execution.failure_count, 0);
    assert.equal(execution.failure, null);
    assert.ok(execution.started_at && execution.finished_at);
    assert.equal(execution.folder_path, `${job.jobId}/${executionId}`);
    for (const step of await stepRows(executionId)) {
      assert.equal(step.status, 'succeeded');
      assert.equal(step.batch_count, 3);
      assert.equal(step.batches_done, 3);
    }
    const batches = await batchRows(executionId);
    assert.equal(batches.length, 6);
    assert.deepEqual(
      batches.map((batch) => [
        batch.step_name,
        batch.batch,
        batch.item_count,
        batch.success_count,
      ]),
      [
        ['updateApiData', 0, 2, 2],
        ['updateApiData', 1, 2, 2],
        ['updateApiData', 2, 1, 1],
        ['updateEntityCache', 0, 2, 2],
        ['updateEntityCache', 1, 2, 2],
        ['updateEntityCache', 2, 1, 1],
      ],
    );
    for (const batch of batches) {
      assert.equal(batch.status, 'succeeded');
      assert.equal(batch.failure_count, 0);
    }

    const state = await jobState(job.jobId);
    // begin, two step starts, six batch claims, six batch finishes, two step finishes, and the
    // summary: one publication per state change, and one revision raise per publication.
    assert.equal(state.publications.length, 18);
    assert.equal(state.revision, before.revision + 18);
    for (const publication of state.publications) {
      assert.deepEqual(publication.device_ids, []);
      assert.deepEqual(publication.removed_ids, []);
    }

    const idText = JSON.stringify(job.ids);
    for (const sql of [
      'SELECT to_jsonb(j)::text AS row FROM cc.jobs j WHERE j.job_id=$1',
      'SELECT to_jsonb(e)::text AS row FROM cc.job_executions e WHERE e.job_id=$1',
      'SELECT to_jsonb(s)::text AS row FROM cc.job_execution_steps s JOIN cc.job_executions e ON e.execution_id=s.execution_id WHERE e.job_id=$1',
      'SELECT to_jsonb(b)::text AS row FROM cc.job_execution_batches b JOIN cc.job_executions e ON e.execution_id=b.execution_id WHERE e.job_id=$1',
      'SELECT to_jsonb(p)::text AS row FROM cc.job_publications p WHERE p.job_id=$1',
    ]) {
      const rows = (await migrator.query(sql, [job.jobId])).rows;
      assert.ok(rows.length > 0, sql);
      for (const row of rows)
        for (const id of job.ids)
          assert.equal(row.row.includes(id), false, `${id} reached PostgreSQL`);
    }
    assert.ok(idText.length > 0);

    const count = (await jobState(job.jobId)).publications.length;
    // The execution is terminal now. A repeated batch call replays the recorded result, writes
    // nothing, and sends nothing (Kestra spike 2026-12-11, requirement 2).
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    assert.deepEqual(await batchOf(job, executionId, 'updateEntityCache', 2), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 0 },
    });
    assert.equal(
      (await jobState(job.jobId)).publications.length,
      count,
      'a replay writes nothing',
    );
    assert.deepEqual(job.spy.sent, job.ids, 'a replay sends nothing');
  },
);

test(
  'a finished batch of a running execution answers done and writes nothing',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2), echoItem(3)],
      batchSize: 2,
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.deepEqual(split.body, {
      batches: [0, 1],
      steps: ['updateApiData', 'updateEntityCache'],
      tail: [],
      after: [],
    });
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 0), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    const count = (await jobState(job.jobId)).publications.length;
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 0), {
      status: 200,
      body: { outcome: 'done', successCount: 2, failureCount: 0 },
    });
    assert.equal(
      (await jobState(job.jobId)).publications.length,
      count,
      'the repeat writes nothing',
    );
    assert.deepEqual(
      job.spy.sent,
      job.ids.slice(0, 2),
      'the repeat sends nothing',
    );
  },
);

test(
  'an item-level failure answers 200 and lands in the counts',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2, { fail: 'quota' })],
      batchSize: 2,
      roundSize: 2,
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.deepEqual(
      await batchOf(job, executionId, 'updateApiData', split.body.batches[0]),
      {
        status: 200,
        body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
      },
    );
    assert.deepEqual(await batchOf(job, executionId, 'updateEntityCache', 0), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
    });
    const final = await finalizeJob(job, executionId);
    assert.deepEqual(final.body, {
      status: 'completed-with-errors',
      successCount: 1,
      failureCount: 1,
    });
    const file = JSON.parse(
      await readFile(
        join(folder, 'jobs', resultsPath(job.jobId, executionId)),
        'utf8',
      ),
    );
    assert.deepEqual(file.failure, [{ [job.ids[1]]: { error: 'quota' } }]);
  },
);

/** A definition of the verify kind around the echo steps (review round 1 R5). */
function verifyDefinition(base) {
  return {
    ...base,
    steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
    resultStep: 'verifyApiData',
    handlers: {
      updateApiData: base.handlers.updateApiData,
      verifyApiData: {
        input: 'updateApiData',
        async verify(input) {
          // Settle every unknown write from a read-back: each input ID answers one success entry.
          const success = [...input.success];
          for (const entry of input.failure) {
            const id = Object.keys(entry)[0];
            success.push({ [id]: { value: `verified-${id}` } });
          }
          return { success, failure: [] };
        },
      },
      updateEntityCache: {
        input: 'verifyApiData',
        apply: base.handlers.updateEntityCache.apply,
      },
    },
  };
}

test(
  'the verify step settles its input on the real database and feeds the cache step',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1, { fail: 'unknown' }), echoItem(2)],
      batchSize: 2,
      definition: verifyDefinition,
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.deepEqual(split.body, {
      batches: [0],
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      tail: [],
      after: [],
    });
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 0), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
    });
    assert.deepEqual(await batchOf(job, executionId, 'verifyApiData', 0, 0), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    // The verify result file holds each input ID exactly once, and the cache step reads it.
    const file = JSON.parse(
      await readFile(
        join(
          folder,
          'jobs',
          batchResultsPath(job.jobId, executionId, 'verifyApiData', 0),
        ),
        'utf8',
      ),
    );
    assert.deepEqual(
      file.success.map(Object.keys).flat().sort(),
      [...job.ids].sort(),
    );
    assert.deepEqual(file.failure, []);
    assert.deepEqual(
      await batchOf(job, executionId, 'updateEntityCache', 0, 0),
      {
        status: 200,
        body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
      },
    );
    assert.deepEqual([...job.spy.applied].sort(), [...job.ids].sort());
    assert.deepEqual(await finalizeJob(job, executionId), {
      status: 200,
      body: { status: 'completed', successCount: 2, failureCount: 0 },
    });
  },
);

test(
  'a verify step without its updateApiData file answers step-input-missing',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1)],
      batchSize: 1,
      definition: verifyDefinition,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    assert.deepEqual(await batchOf(job, executionId, 'verifyApiData', 0, 0), {
      status: 409,
      body: { error: 'step-input-missing' },
    });
    // Split starts every step; the refusal writes no verify result file.
    assert.equal(
      (await stepRows(executionId)).find(
        (step) => step.step_name === 'verifyApiData',
      ).status,
      'running',
    );
    assert.equal(
      await store.exists(
        batchResultsPath(job.jobId, executionId, 'verifyApiData', 0),
      ),
      false,
    );
  },
);

test(
  'split refuses a batch file with other content and starts no step',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({ batchSize: 2 });
    const { executionId } = await beginJob(job);
    const path = batchPath(job.jobId, executionId, 'updateApiData', 0);
    await store.writeJson(path, { batch: 0, items: [echoItem(9)] }, 1_000_000);
    const before = await readFile(join(folder, 'jobs', path), 'utf8');
    const answer = await splitJob(job, executionId);
    assert.equal(answer.status, 409);
    assert.deepEqual(answer.body, { error: 'job-file-conflict' });
    assert.equal(await readFile(join(folder, 'jobs', path), 'utf8'), before);
    const steps = await stepRows(executionId);
    assert.ok(
      steps.every(
        (step) => step.status === 'pending' && step.batch_count === null,
      ),
    );
  },
);

test(
  'the attempt fence answers stale, busy, and a higher attempt takes over',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({ batchSize: 2 });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.deepEqual(split.body, {
      batches: [0, 1, 2],
      steps: ['updateApiData', 'updateEntityCache'],
      tail: [],
      after: [],
    });
    const claim = (batch, attempt) =>
      one('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result', [
        customerId,
        executionId,
        'updateApiData',
        batch,
        attempt,
      ]).then((row) => row.result);
    const first = await claim(0, 3);
    assert.equal(first.outcome, 'running');
    assert.ok(first.publication);
    const same = await claim(0, 3);
    assert.equal(same.outcome, 'running');
    assert.equal('publication' in same, false);
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 3), {
      status: 409,
      body: { error: 'step-busy' },
    });
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 2), {
      status: 200,
      body: { outcome: 'stale', successCount: 0, failureCount: 0 },
    });
    assert.equal(
      await store.exists(
        batchResultsPath(job.jobId, executionId, 'updateApiData', 0),
      ),
      false,
    );
    assert.deepEqual(job.spy.sent, []);
    // A higher attempt takes the batch over and runs it.
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 4), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    assert.deepEqual(job.spy.sent, job.ids.slice(0, 2));
  },
);

test(
  'R1: a post-claim failure releases the batch and the repeated attempt recovers in both paths',
  { timeout: 180_000 },
  async () => {
    for (const failingStep of ['updateApiData', 'updateEntityCache']) {
      const job = await createJob({
        items: [echoItem(1), echoItem(2)],
        batchSize: 2,
      });
      const definition = job.frame.options.types.get('deviceUpdate');
      const method = failingStep === 'updateApiData' ? 'sendRound' : 'apply';
      const handler = definition.handlers[failingStep];
      const original = handler[method];
      let invocations = 0;
      handler[method] = async (...args) => {
        invocations += 1;
        if (invocations === 1)
          throw new Error('synthetic fault after the claim');
        return await original(...args);
      };
      const { executionId } = await beginJob(job);
      await splitJob(job, executionId);
      if (failingStep === 'updateEntityCache')
        assert.equal(
          (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
          200,
          'the data step succeeds before the cache fault',
        );
      const failed = await batchOf(job, executionId, failingStep, 0, 0);
      assert.deepEqual(failed, {
        status: 503,
        body: { error: 'job-step-unavailable' },
      });
      const released = await one(
        `SELECT status,attempt,released_attempt FROM cc.job_execution_batches
          WHERE execution_id=$1 AND step_name=$2 AND batch=0`,
        [executionId, failingStep],
      );
      assert.equal(
        released.status,
        'running',
        `${failingStep}: the failed owner keeps the running row`,
      );
      assert.equal(released.attempt, 0);
      assert.equal(
        released.released_attempt,
        0,
        `${failingStep}: the failed owner released its claim`,
      );
      // The pinned Kestra runtime repeats the call with the same attempt.
      assert.deepEqual(
        await batchOf(job, executionId, failingStep, 0, 0),
        {
          status: 200,
          body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
        },
        `${failingStep}: the repeated attempt claims the released batch`,
      );
      assert.equal(invocations, 2, `${failingStep}: the handler ran again`);
      if (failingStep === 'updateApiData')
        assert.equal(
          (await batchOf(job, executionId, 'updateEntityCache', 0, 0)).status,
          200,
        );
      const final = await finalizeJob(job, executionId);
      assert.equal(final.status, 200);
      assert.equal(final.body.status, 'completed');
      const batches = await batchRows(executionId);
      assert.deepEqual(
        batches.map((batch) => [
          batch.step_name,
          batch.status,
          batch.attempt,
          batch.released_attempt,
        ]),
        [
          ['updateApiData', 'succeeded', 0, null],
          ['updateEntityCache', 'succeeded', 0, null],
        ],
      );
    }
  },
);

test(
  'R1: a duplicate of a live attempt answers busy and never releases the owner claim',
  { timeout: 180_000 },
  async () => {
    const entered = deferred();
    const released = deferred();
    let applies = 0;
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      cacheApply: async (success) => {
        applies += 1;
        if (applies === 1) {
          entered.resolve();
          await released.promise;
        }
        return {
          success: success.map((item) => ({
            [Object.keys(item)[0]]: { cached: true },
          })),
          failure: [],
        };
      },
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    await batchOf(job, executionId, 'updateApiData', 0, 0);
    const owner = batchOf(job, executionId, 'updateEntityCache', 0, 0);
    await entered.promise;
    // The owner holds the claim while it runs; the duplicate of the same attempt writes nothing.
    assert.deepEqual(
      await batchOf(job, executionId, 'updateEntityCache', 0, 0),
      { status: 409, body: { error: 'step-busy' } },
    );
    assert.equal(
      (
        await one(
          `SELECT status,attempt,released_attempt FROM cc.job_execution_batches
            WHERE execution_id=$1 AND step_name='updateEntityCache' AND batch=0`,
          [executionId],
        )
      ).released_attempt,
      null,
      'the duplicate released nothing',
    );
    released.resolve();
    assert.deepEqual(await owner, {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    // A call after the batch finished answers the recorded result, not a claim.
    assert.deepEqual(
      await batchOf(job, executionId, 'updateEntityCache', 0, 0),
      {
        status: 200,
        body: { outcome: 'done', successCount: 2, failureCount: 0 },
      },
    );
  },
);

test(
  'round resume sends only the rounds without a file',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2), echoItem(3)],
      batchSize: 3,
      roundSize: 1,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    await one('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result', [
      customerId,
      executionId,
      'updateApiData',
      0,
      0,
    ]);
    await store.writeJson(
      batchResultsRoundPath(job.jobId, executionId, 'updateApiData', 0, 1),
      { success: [{ [job.ids[0]]: { value: 'value-1' } }], failure: [] },
      1_000_000,
    );
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 1), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 3, failureCount: 0 },
    });
    assert.deepEqual(job.spy.sent, [job.ids[1], job.ids[2]]);
    for (const round of [1, 2, 3])
      assert.equal(
        await store.exists(
          batchResultsRoundPath(
            job.jobId,
            executionId,
            'updateApiData',
            0,
            round,
          ),
        ),
        true,
        `round ${round} stays`,
      );
  },
);

test(
  'a batch with its final file finishes from the file',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({ batchSize: 2 });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    await one('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result', [
      customerId,
      executionId,
      'updateApiData',
      0,
      0,
    ]);
    await store.writeJson(
      batchResultsPath(job.jobId, executionId, 'updateApiData', 0),
      {
        success: [{ [job.ids[0]]: { value: 'value-1' } }],
        failure: [{ [job.ids[1]]: { error: 'quota' } }],
      },
      1_000_000,
    );
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 1), {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
    });
    assert.deepEqual(job.spy.sent, []);
  },
);

test(
  'a cancel between rounds cancels the later items and the run',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2), echoItem(3)],
      batchSize: 3,
      roundSize: 1,
      afterRound: async (round) => {
        if (round !== 1) return;
        const executionId = [...jobExecutionIds][0];
        await migrator.query(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
          cancel_requested_by=$2 WHERE execution_id=$1`,
          [executionId, principal],
        );
      },
    });
    const jobExecutionIds = new Set();
    const { executionId } = await beginJob(job);
    jobExecutionIds.add(executionId);
    await splitJob(job, executionId);
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 0), {
      status: 200,
      body: { outcome: 'cancelled', successCount: 1, failureCount: 2 },
    });
    assert.deepEqual(job.spy.sent, [job.ids[0]]);
    const batch = await one(
      'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
      [executionId, 'updateApiData'],
    );
    assert.equal(batch.status, 'cancelled');
    assert.equal(batch.success_count, 1);
    assert.equal(batch.failure_count, 2);
    assert.equal(batch.cancelled_count, 2, 'the two unsent items');
    await batchOf(job, executionId, 'updateEntityCache', 0);
    const final = {
      status: 200,
      body: { status: 'cancelled', successCount: 1, failureCount: 2 },
    };
    assert.deepEqual(await finalizeJob(job, executionId), final);
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'cancelled');
    assert.ok(execution.cancel_requested_at);
    assert.deepEqual(resultCounts(execution), {
      success: 1,
      failure: 2,
      skipped: 0,
      cancelled: 2,
      unknown: 0,
      expired: 0,
    });
    // A replay sends the same counts, so the function answers done and the row stays.
    assert.deepEqual(await finalizeJob(job, executionId), final);
    assert.deepEqual(await executionRow(executionId), execution);
  },
);

test(
  'a cancel before the first batch counts every item as cancelled and none as failed',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2), echoItem(3)],
    });
    const { executionId } = await beginJob(job);
    await migrator.query(
      `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
        cancel_requested_by=$2 WHERE execution_id=$1`,
      [executionId, principal],
    );
    const split = await splitJob(job, executionId);
    await runBatches(job, executionId, split.body.batches);
    assert.deepEqual(job.spy.sent, []);
    assert.deepEqual((await finalizeJob(job, executionId)).body, {
      status: 'cancelled',
      successCount: 0,
      failureCount: 3,
    });
    assert.deepEqual(resultCounts(await executionRow(executionId)), {
      success: 0,
      failure: 3,
      skipped: 0,
      cancelled: 3,
      unknown: 0,
      expired: 0,
    });
  },
);

test(
  'a skipped, an unknown, and an expired item keep their outcome in the counts and the index',
  { timeout: 120_000 },
  async () => {
    // Each outcome has its own number of items, so no count can stand in for another one.
    const codes = [
      ...Array(4).fill(null),
      ...Array(4).fill('quota'),
      'skipped',
      ...Array(2).fill('unknown'),
      ...Array(3).fill('expired'),
    ];
    const job = await createJob({
      items: codes.map((fail, index) =>
        echoItem(index + 1, fail === null ? {} : { fail }),
      ),
      batchSize: codes.length,
      roundSize: codes.length,
      definition: (base) => ({ ...base, entityIndex: {} }),
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    await runBatches(job, executionId, split.body.batches);
    const counts = {
      success: 4,
      failure: 10,
      skipped: 1,
      cancelled: 0,
      unknown: 2,
      expired: 3,
    };
    const batches = (
      await migrator.query(
        'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1',
        [executionId],
      )
    ).rows;
    assert.deepEqual(batches.map(resultCounts), Array(2).fill(counts));
    assert.deepEqual((await finalizeJob(job, executionId)).body, {
      status: 'needs-review',
      successCount: 4,
      failureCount: 10,
    });
    assert.deepEqual(resultCounts(await executionRow(executionId)), counts);
    const index = (
      await migrator.query(
        'SELECT item_key,outcome FROM cc.entity_job_index WHERE execution_id=$1',
        [executionId],
      )
    ).rows;
    assert.deepEqual(
      Object.fromEntries(index.map((row) => [row.item_key, row.outcome])),
      Object.fromEntries(
        codes.map((code, position) => [
          job.ids[position],
          code === null ? 'succeeded' : code === 'quota' ? 'failed' : code,
        ]),
      ),
    );
  },
);

test(
  'finalize with the errors branch counts a missing batch as interrupted',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 1,
      roundSize: 1,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    assert.deepEqual(await finalizeJob(job, executionId, true), {
      status: 200,
      body: { status: 'failed', successCount: 0, failureCount: 2 },
    });
    const file = JSON.parse(
      await readFile(
        join(folder, 'jobs', resultsPath(job.jobId, executionId)),
        'utf8',
      ),
    );
    assert.deepEqual(file.failure, [
      { [job.ids[0]]: { error: 'interrupted' } },
      { [job.ids[1]]: { error: 'interrupted' } },
    ]);
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'failed');
    assert.equal(execution.failure, 'interrupted');
    // The in-flight batch call after the end sends nothing and answers `execution-ended`.
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 0), {
      status: 409,
      body: { error: 'execution-ended' },
    });
    assert.deepEqual(job.spy.sent, []);
    assert.equal(
      await store.exists(
        batchResultsPath(job.jobId, executionId, 'updateApiData', 0),
      ),
      false,
    );
  },
);

test(
  'an empty job answers no batch and ends completed with no count',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({ items: [], batchSize: 2 });
    const { executionId } = await beginJob(job);
    assert.deepEqual((await splitJob(job, executionId)).body, {
      batches: [],
      steps: ['updateApiData', 'updateEntityCache'],
      tail: [],
      after: [],
    });
    assert.deepEqual(await finalizeJob(job, executionId), {
      status: 200,
      body: { status: 'completed', successCount: 0, failureCount: 0 },
    });
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'completed');
    assert.equal(execution.success_count, 0);
    assert.equal(execution.failure_count, 0);
    assert.ok(terminalStatuses.has(execution.status));
  },
);

test(
  'an interrupted summary replays through HTTP with its recorded code',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 1,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    const first = await finalizeJob(job, executionId, true);
    assert.deepEqual(first, {
      status: 200,
      body: { status: 'failed', successCount: 0, failureCount: 2 },
    });
    const path = join(folder, 'jobs', resultsPath(job.jobId, executionId));
    const bytes = await readFile(path, 'utf8');
    const file = JSON.parse(bytes);
    assert.deepEqual(file.failure, [
      { [job.ids[0]]: { error: 'interrupted' } },
      { [job.ids[1]]: { error: 'interrupted' } },
    ]);
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'failed');
    assert.equal(execution.failure, 'interrupted');
    const settled = await jobState(job.jobId);
    // The repeat of the errors branch and a later ordinary finalize both replay the recorded
    // summary: no rewrite, no state call that writes, no publication (R1).
    assert.deepEqual(await finalizeJob(job, executionId, true), first);
    assert.deepEqual(await finalizeJob(job, executionId), first);
    assert.equal(await readFile(path, 'utf8'), bytes, 'the file stays');
    const after = await jobState(job.jobId);
    assert.equal(after.publications.length, settled.publications.length);
    assert.equal(after.revision, settled.revision);
    const repeated = await executionRow(executionId);
    assert.equal(repeated.failure, 'interrupted');
    assert.equal(repeated.success_count, 0);
    assert.equal(repeated.failure_count, 2);
  },
);

test(
  'an ordinary failed summary records its reason and replays',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1, { fail: 'quota' }), echoItem(2, { fail: 'quota' })],
      batchSize: 2,
      roundSize: 2,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    assert.equal(
      (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
      200,
    );
    assert.equal(
      (await batchOf(job, executionId, 'updateEntityCache', 0, 0)).status,
      200,
    );
    assert.deepEqual(await finalizeJob(job, executionId), {
      status: 200,
      body: { status: 'failed', successCount: 0, failureCount: 2 },
    });
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'failed');
    assert.equal(
      execution.failure,
      'quota',
      'the summary records the one reason of the result file',
    );
    const settled = await jobState(job.jobId);
    const path = join(folder, 'jobs', resultsPath(job.jobId, executionId));
    const bytes = await readFile(path, 'utf8');
    assert.deepEqual(await finalizeJob(job, executionId), {
      status: 200,
      body: { status: 'failed', successCount: 0, failureCount: 2 },
    });
    assert.equal(await readFile(path, 'utf8'), bytes);
    const after = await jobState(job.jobId);
    assert.equal(after.publications.length, settled.publications.length);
    assert.equal(after.revision, settled.revision);
  },
);

test(
  'a cancelled recovery keeps a recorded round success and the cache applies it',
  { timeout: 120_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      roundSize: 1,
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    // Attempt 0 claimed the batch and persisted round 1, then died before its final file.
    await one('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result', [
      customerId,
      executionId,
      'updateApiData',
      0,
      0,
    ]);
    await store.writeJson(
      batchResultsRoundPath(job.jobId, executionId, 'updateApiData', 0, 1),
      { success: [{ [job.ids[0]]: { value: 'value-1' } }], failure: [] },
      1_000_000,
    );
    await migrator.query(
      `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
        cancel_requested_by=$2 WHERE execution_id=$1`,
      [executionId, principal],
    );
    assert.deepEqual(await batchOf(job, executionId, 'updateApiData', 0, 1), {
      status: 200,
      body: { outcome: 'cancelled', successCount: 1, failureCount: 1 },
    });
    assert.deepEqual(job.spy.sent, [], 'no unsent item reaches the handler');
    const file = JSON.parse(
      await readFile(
        join(
          folder,
          'jobs',
          batchResultsPath(job.jobId, executionId, 'updateApiData', 0),
        ),
        'utf8',
      ),
    );
    assert.deepEqual(file.success, [{ [job.ids[0]]: { value: 'value-1' } }]);
    assert.deepEqual(file.failure, [{ [job.ids[1]]: { error: 'cancelled' } }]);
    // Decision E: the confirmed success must reach the EntityCache.
    assert.deepEqual(
      await batchOf(job, executionId, 'updateEntityCache', 0, 0),
      {
        status: 200,
        body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
      },
    );
    assert.deepEqual(job.spy.applied, [job.ids[0]]);
    assert.deepEqual(await finalizeJob(job, executionId), {
      status: 200,
      body: { status: 'cancelled', successCount: 1, failureCount: 1 },
    });
    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'cancelled');
  },
);

/** A promise with its resolve function, for the held cache attempts. */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test(
  'overlapping cache attempts keep the file and the SQL counts equal in both orders',
  { timeout: 180_000 },
  async () => {
    for (const order of ['superseded-first', 'current-first']) {
      const gates = new Map();
      const applied = new Map();
      const gate = (attempt, outcome) => {
        const record = {
          entered: deferred(),
          released: deferred(),
          complete: (success) => {
            const answer = outcome(success);
            applied.set(
              attempt,
              answer.success.map((item) => Object.keys(item)[0]),
            );
            return answer;
          },
        };
        gates.set(attempt, record);
        return record;
      };
      gate(0, (success) => ({
        success: success
          .slice(0, 1)
          .map((item) => ({ [Object.keys(item)[0]]: { cached: true } })),
        failure: success.slice(1).map((item) => ({
          [Object.keys(item)[0]]: { error: 'cache-write-failed' },
        })),
      }));
      gate(1, (success) => ({
        success: success.map((item) => ({
          [Object.keys(item)[0]]: { cached: true },
        })),
        failure: [],
      }));
      const job = await createJob({
        items: [echoItem(1), echoItem(2)],
        batchSize: 2,
        cacheApply: async (success, context) => {
          const record = gates.get(context.attempt);
          record.entered.resolve();
          await record.released.promise;
          return record.complete(success);
        },
      });
      const { executionId } = await beginJob(job);
      await splitJob(job, executionId);
      assert.equal(
        (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
        200,
      );
      // Both attempts pass their claim and enter apply; attempt 1 owns the batch.
      const first = batchOf(job, executionId, 'updateEntityCache', 0, 0);
      await gates.get(0).entered.promise;
      const second = batchOf(job, executionId, 'updateEntityCache', 0, 1);
      await gates.get(1).entered.promise;
      let stale;
      if (order === 'superseded-first') {
        gates.get(0).released.resolve();
        stale = await first;
        gates.get(1).released.resolve();
        assert.deepEqual(await second, {
          status: 200,
          body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
        });
        assert.deepEqual(
          stale,
          {
            status: 200,
            body: { outcome: 'stale', successCount: 0, failureCount: 0 },
          },
          'the superseded finish answers numeric stale (R4)',
        );
      } else {
        gates.get(1).released.resolve();
        assert.deepEqual(await second, {
          status: 200,
          body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
        });
        gates.get(0).released.resolve();
        assert.deepEqual(
          await first,
          {
            status: 200,
            body: { outcome: 'done', successCount: 2, failureCount: 0 },
          },
          'the superseded finish answers the recorded counts',
        );
      }
      assert.deepEqual(applied.get(0), [job.ids[0]]);
      assert.deepEqual(applied.get(1), job.ids);
      const batch = await one(
        'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
        [executionId, 'updateEntityCache'],
      );
      assert.equal(batch.status, 'succeeded', order);
      assert.equal(batch.success_count, 2, order);
      assert.equal(batch.failure_count, 0, order);
      const file = JSON.parse(
        await readFile(
          join(
            folder,
            'jobs',
            batchResultsPath(job.jobId, executionId, 'updateEntityCache', 0),
          ),
          'utf8',
        ),
      );
      assert.deepEqual(
        file,
        {
          success: job.ids.map((id) => ({ [id]: { cached: true } })),
          failure: [],
        },
        order,
      );
      // Provenance: the canonical bytes are the current attempt's applied result, not the
      // superseded attempt's one success and one failure.
      assert.deepEqual(
        file.success.map((item) => Object.keys(item)[0]),
        applied.get(1),
        `${order}: the canonical file carries the current attempt result`,
      );
    }
  },
);

/** Poll a check until it answers true or the timeout passes. */
async function eventually(check, timeout = 15_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test(
  'a takeover claim waits for the canonical publication and keeps the owner result',
  { timeout: 180_000 },
  async () => {
    const entered = deferred();
    const release = deferred();
    let held = false;
    let secondApply = false;
    const holding = Object.create(store);
    holding.writeJson = async (target, value, max) => {
      if (
        !held &&
        typeof target === 'string' &&
        target.endsWith('/updateEntityCache/batchResults0.json')
      ) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return await store.writeJson(target, value, max);
    };
    let publisherPid;
    const database = frameDatabase(runtime, async (client) => {
      publisherPid = Number(
        (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
    });
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      store: holding,
      database,
      cacheApply: async (success, context) => {
        if (context.attempt === 1) secondApply = true;
        const cached = (item) => ({
          [Object.keys(item)[0]]: { cached: true },
        });
        return context.attempt === 0
          ? {
              success: success.slice(0, 1).map(cached),
              failure: success.slice(1).map((item) => ({
                [Object.keys(item)[0]]: { error: 'cache-write-failed' },
              })),
            }
          : { success: success.map(cached), failure: [] };
      },
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    // The data step of both items succeeds, so both cache attempts have the same input.
    assert.equal(
      (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
      200,
    );
    const owner = batchOf(job, executionId, 'updateEntityCache', 0, 0);
    await entered.promise;
    // Attempt 0 owns the batch and holds its claim fence through the canonical write.
    const takeover = batchOf(job, executionId, 'updateEntityCache', 0, 1);
    let waits = false;
    try {
      waits = await eventually(async () => {
        // The runtime role reads its own sessions; another role cannot see their wait events.
        const row = (
          await runtime.query(
            `SELECT $1::int = ANY(pg_blocking_pids(pid)) AS blocked
               FROM pg_stat_activity
              WHERE datname=current_database() AND usename='cc-app'
                AND wait_event_type='Lock' AND pid<>$1 LIMIT 1`,
            [publisherPid],
          )
        ).rows[0];
        return row?.blocked === true;
      });
      assert.equal(
        waits,
        true,
        'the higher attempt claim waits for the publication fence',
      );
    } finally {
      release.resolve();
    }
    assert.deepEqual(await owner, {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
    });
    const settled = await jobState(job.jobId);
    assert.deepEqual(await takeover, {
      status: 200,
      body: { outcome: 'done', successCount: 1, failureCount: 1 },
    });
    assert.equal(secondApply, false, 'the takeover applies nothing');
    const after = await jobState(job.jobId);
    assert.equal(
      after.revision,
      settled.revision,
      'the takeover adds no revision',
    );
    assert.equal(after.publications.length, settled.publications.length);
    const file = JSON.parse(
      await readFile(
        join(
          folder,
          'jobs',
          batchResultsPath(job.jobId, executionId, 'updateEntityCache', 0),
        ),
        'utf8',
      ),
    );
    assert.deepEqual(
      file,
      {
        success: [{ [job.ids[0]]: { cached: true } }],
        failure: [{ [job.ids[1]]: { error: 'cache-write-failed' } }],
      },
      'the canonical file carries the owner result',
    );
    const batch = await one(
      'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
      [executionId, 'updateEntityCache'],
    );
    assert.equal(batch.status, 'succeeded');
    assert.equal(batch.attempt, 0, 'the owner keeps the batch');
    assert.equal(batch.success_count, 1);
    assert.equal(batch.failure_count, 1);
  },
);

/**
 * Hold the canonical write of one cache attempt. The frame's publication transaction must keep
 * the design 4.3 claim through this write under the production idle deadline (`SET LOCAL`).
 */
function holdCanonicalWrite(entered, release) {
  let held = false;
  const holding = Object.create(store);
  holding.writeJson = async (target, value, max) => {
    if (
      !held &&
      typeof target === 'string' &&
      target.endsWith('/updateEntityCache/batchResults0.json')
    ) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return await store.writeJson(target, value, max);
  };
  return holding;
}

/** The cache outcome of a superseded attempt: one success and one refusal. */
function cacheOutcome(success, attempt) {
  const cached = (item) => ({ [Object.keys(item)[0]]: { cached: true } });
  if (attempt === 0)
    return {
      success: success.slice(0, 1).map(cached),
      failure: success.slice(1).map((item) => ({
        [Object.keys(item)[0]]: { error: 'cache-write-failed' },
      })),
    };
  return { success: success.map(cached), failure: [] };
}

test(
  'R3: the claim fence outlives the idle deadline and keeps the owner result',
  { timeout: 180_000 },
  async () => {
    const entered = deferred();
    const release = deferred();
    let laterApply = false;
    const clientErrors = [];
    const onError = (error) => clientErrors.push(error.code);
    runtime.on('error', onError);
    let publisherPid;
    let policy;
    const database = frameDatabase(runtime, async (client) => {
      if (publisherPid !== undefined) return;
      publisherPid = Number(
        (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
      policy = (await client.query('SHOW idle_in_transaction_session_timeout'))
        .rows[0].idle_in_transaction_session_timeout;
    });
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      store: holdCanonicalWrite(entered, release),
      database,
      cacheApply: async (success, context) => {
        if (context.attempt !== 0) laterApply = true;
        return cacheOutcome(success, context.attempt);
      },
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    assert.equal(
      (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
      200,
    );
    const owner = batchOf(job, executionId, 'updateEntityCache', 0, 0);
    await entered.promise;
    assert.equal(
      policy,
      '5s',
      'the fixture pool carries the production idle deadline',
    );
    // The write holds longer than the five-second idle deadline, with no SQL in between.
    await new Promise((done) => setTimeout(done, 5_500));
    const state = (
      await runtime.query(
        'SELECT state FROM pg_stat_activity WHERE pid=$1 AND usename=$2',
        [publisherPid, 'cc-app'],
      )
    ).rows[0];
    assert.equal(
      state?.state,
      'idle in transaction',
      'the publication transaction survives the idle deadline',
    );
    assert.deepEqual(
      clientErrors,
      [],
      'the idle deadline terminates no publication session',
    );
    // A higher attempt arrives after the deadline and must still wait for the claim.
    const takeover = batchOf(job, executionId, 'updateEntityCache', 0, 1);
    try {
      assert.equal(
        await eventually(async () => {
          const row = (
            await runtime.query(
              `SELECT $1::int = ANY(pg_blocking_pids(pid)) AS blocked
                 FROM pg_stat_activity
                WHERE datname=current_database() AND usename='cc-app'
                  AND wait_event_type='Lock' AND pid<>$1 LIMIT 1`,
              [publisherPid],
            )
          ).rows[0];
          return row?.blocked === true;
        }, 3_000),
        true,
        'the takeover claim waits after the idle deadline',
      );
    } finally {
      release.resolve();
    }
    assert.deepEqual(await owner, {
      status: 200,
      body: { outcome: 'succeeded', successCount: 1, failureCount: 1 },
    });
    assert.deepEqual(await takeover, {
      status: 200,
      body: { outcome: 'done', successCount: 1, failureCount: 1 },
    });
    assert.equal(laterApply, false, 'the waiting attempt applies nothing');
    // The other completion order: a caller that arrives after the publication.
    assert.deepEqual(
      await batchOf(job, executionId, 'updateEntityCache', 0, 2),
      {
        status: 200,
        body: { outcome: 'done', successCount: 1, failureCount: 1 },
      },
    );
    assert.equal(laterApply, false);
    const file = JSON.parse(
      await readFile(
        join(
          folder,
          'jobs',
          batchResultsPath(job.jobId, executionId, 'updateEntityCache', 0),
        ),
        'utf8',
      ),
    );
    assert.deepEqual(
      file,
      {
        success: [{ [job.ids[0]]: { cached: true } }],
        failure: [{ [job.ids[1]]: { error: 'cache-write-failed' } }],
      },
      'the canonical file carries the owner result',
    );
    const batch = await one(
      'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
      [executionId, 'updateEntityCache'],
    );
    assert.equal(batch.status, 'succeeded');
    assert.equal(batch.attempt, 0, 'the owner keeps the batch');
    assert.equal(batch.success_count, 1);
    assert.equal(batch.failure_count, 1);
    runtime.removeListener('error', onError);
  },
);

test(
  'R3: an older attempt waits on a newer owner publication and keeps the owner result',
  { timeout: 180_000 },
  async () => {
    const entered = deferred();
    const release = deferred();
    let laterApply = false;
    let publisherPid;
    let policy;
    const database = frameDatabase(runtime, async (client) => {
      if (publisherPid !== undefined) return;
      publisherPid = Number(
        (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
      policy = (await client.query('SHOW idle_in_transaction_session_timeout'))
        .rows[0].idle_in_transaction_session_timeout;
    });
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      store: holdCanonicalWrite(entered, release),
      database,
      cacheApply: async (success, context) => {
        if (context.attempt === 0) laterApply = true;
        return context.attempt === 1
          ? {
              success: success.map((item) => ({
                [Object.keys(item)[0]]: { cached: true },
              })),
              failure: [],
            }
          : {
              success: [],
              failure: success.map((item) => ({
                [Object.keys(item)[0]]: { error: 'cache-write-failed' },
              })),
            };
      },
    });
    const { executionId } = await beginJob(job);
    await splitJob(job, executionId);
    assert.equal(
      (await batchOf(job, executionId, 'updateApiData', 0, 0)).status,
      200,
    );
    // Attempt 1 takes over the batch and owns the canonical publication.
    const owner = batchOf(job, executionId, 'updateEntityCache', 0, 1);
    await entered.promise;
    assert.equal(policy, '5s');
    await new Promise((done) => setTimeout(done, 5_500));
    // The older attempt arrives after the deadline: its claim waits on the owner's publication.
    const older = batchOf(job, executionId, 'updateEntityCache', 0, 0);
    try {
      assert.equal(
        await eventually(async () => {
          const row = (
            await runtime.query(
              `SELECT $1::int = ANY(pg_blocking_pids(pid)) AS blocked
                 FROM pg_stat_activity
                WHERE datname=current_database() AND usename='cc-app'
                  AND wait_event_type='Lock' AND pid<>$1 LIMIT 1`,
              [publisherPid],
            )
          ).rows[0];
          return row?.blocked === true;
        }, 3_000),
        true,
        'the older attempt claim waits on the publication fence',
      );
    } finally {
      release.resolve();
    }
    assert.deepEqual(await owner, {
      status: 200,
      body: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    assert.deepEqual(await older, {
      status: 200,
      body: { outcome: 'done', successCount: 2, failureCount: 0 },
    });
    assert.equal(laterApply, false, 'the older attempt applies nothing');
    const file = JSON.parse(
      await readFile(
        join(
          folder,
          'jobs',
          batchResultsPath(job.jobId, executionId, 'updateEntityCache', 0),
        ),
        'utf8',
      ),
    );
    assert.deepEqual(
      file,
      {
        success: job.ids.map((id) => ({ [id]: { cached: true } })),
        failure: [],
      },
      'the canonical file carries the newer owner result',
    );
    const batch = await one(
      'SELECT * FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
      [executionId, 'updateEntityCache'],
    );
    assert.equal(batch.status, 'succeeded');
    assert.equal(batch.attempt, 1, 'the newer owner keeps the batch');
    assert.equal(batch.success_count, 2);
    assert.equal(batch.failure_count, 0);
  },
);

/**
 * Card 6b guard G1. One command issue batch whose second round fails after its first round file
 * exists. The Kestra retry of the same attempt sends no device of the recorded round, so no device
 * gets a second command (ruling Q8).
 */
test('G1: a retried issue attempt sends no device of a round whose file exists', async () => {
  const job = await createCommandJob();
  const began = await beginJob(job);
  const split = await splitJob(job, began.executionId);
  assert.equal(split.status, 200, JSON.stringify(split.body));
  assert.deepEqual(split.body, {
    batches: [0],
    steps: ['issueCommands'],
    tail: [],
    after: [],
    pollStep: 'pollCommands',
  });
  // The first call sends round 1 and fails on round 2, after the round 1 file exists.
  const first = await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  assert.equal(first.status, 503, JSON.stringify(first.body));
  assert.deepEqual(job.spy.sentRounds, [['dev-1', 'dev-2']]);
  assert.equal(
    await store.exists(
      batchResultsRoundPath(
        job.jobId,
        began.executionId,
        'issueCommands',
        0,
        1,
      ),
    ),
    true,
  );
  // The repeated attempt takes the released claim back, reads round 1, and sends round 2 only.
  const retry = await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body, {
    outcome: 'succeeded',
    successCount: 4,
    failureCount: 0,
  });
  assert.deepEqual(job.spy.sentRounds, [
    ['dev-1', 'dev-2'],
    ['dev-3', 'dev-4'],
  ]);
});

/**
 * Review round 1, R3. The poll path must keep the claim fence through every file and row write.
 * A live duplicate answers 409, a newer attempt takes the batch from a blocked older owner, a
 * failed owner gives its claim back, and a final file whose finish call was lost records the row.
 */
test('R3: a live duplicate poll answers 409 without a second handler or a release', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const job = await createCommandJob({
    failRound: null,
    poll: async (state, context) => {
      if (context.attempt === 0) await gate;
      return settleCommands(state);
    },
  });
  const began = await beginJob(job);
  const split = await splitJob(job, began.executionId);
  assert.equal(split.status, 200, JSON.stringify(split.body));
  const issue = await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  assert.equal(issue.status, 200, JSON.stringify(issue.body));
  const owner = pollOf(job, began.executionId, 0, 0);
  await eventually(async () => job.spy.pollCalls.length === 1);
  // The owner holds the claim with no release marker. The duplicate must not poll or release it.
  assert.deepEqual(await pollOf(job, began.executionId, 0, 0), {
    status: 409,
    body: { error: 'step-busy' },
  });
  assert.equal(job.spy.pollCalls.length, 1);
  const held = await pollRow(began.executionId);
  assert.equal(held.status, 'running');
  assert.equal(held.released_attempt, null);
  release();
  const answer = await owner;
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { done: true, waitSeconds: 0 });
  const done = await pollRow(began.executionId);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.attempt, 0);
});

test('R3: a newer poll attempt takes the batch and the stale owner publishes nothing', async () => {
  let releaseOlder;
  let releaseNewer;
  const olderGate = new Promise((resolve) => {
    releaseOlder = resolve;
  });
  const newerGate = new Promise((resolve) => {
    releaseNewer = resolve;
  });
  const job = await createCommandJob({
    failRound: null,
    poll: async (state, context) => {
      if (context.attempt === 0) {
        await olderGate;
        // The stale owner would publish failures if its publication were not fenced.
        return {
          success: [],
          failure: (state.issued ?? []).map((entry) => ({
            [Object.keys(entry)[0]]: { error: 'command-not-found' },
          })),
        };
      }
      await newerGate;
      return settleCommands(state);
    },
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  const older = pollOf(job, began.executionId, 0, 0);
  await eventually(async () => job.spy.pollCalls.length === 1);
  // The newer attempt takes the batch while the older handler still waits.
  const newer = pollOf(job, began.executionId, 1, 1);
  await eventually(async () => job.spy.pollCalls.length === 2);
  // Release the older owner first: its publication must not land over the newer owner.
  releaseOlder();
  const stale = await older;
  assert.equal(stale.status, 200, JSON.stringify(stale.body));
  assert.deepEqual(stale.body, { done: false, waitSeconds: 1 });
  releaseNewer();
  const current = await newer;
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.deepEqual(current.body, { done: true, waitSeconds: 0 });
  assert.deepEqual(
    job.spy.pollCalls.map((entry) => entry.attempt),
    [0, 11],
  );
  const file = await store.readJson(
    batchResultsPath(job.jobId, began.executionId, 'pollCommands', 0),
    1_000_000,
  );
  assert.equal(file.issued, undefined);
  assert.deepEqual(file.failure, [], 'the stale failures never reach the file');
  assert.deepEqual(
    file.success.map((entry) => Object.keys(entry)[0]),
    ['dev-1', 'dev-2', 'dev-3', 'dev-4'],
  );
  const row = await pollRow(began.executionId);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.attempt, 11, 'the newer owner keeps the batch');
  assert.equal(row.success_count, 4);
});

test('R3: a failed poll owner releases and the repeated attempt recovers', async () => {
  let failures = 1;
  const job = await createCommandJob({
    failRound: null,
    poll: async (state) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('The handler failed after the claim.');
      }
      return settleCommands(state);
    },
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  assert.deepEqual(await pollOf(job, began.executionId, 0, 0), {
    status: 503,
    body: { error: 'job-step-unavailable' },
  });
  const released = await pollRow(began.executionId);
  assert.equal(released.status, 'running');
  assert.equal(released.released_attempt, 0);
  // The pinned Kestra runtime repeats the same attempt; the release lets it recover.
  const retry = await pollOf(job, began.executionId, 0, 0);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body, { done: true, waitSeconds: 0 });
  const done = await pollRow(began.executionId);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.attempt, 0);
});

test('R3: a final file whose finish call was lost records the row on the next poll', async () => {
  // The first call writes its files and loses its row commits, as a lost finish leaves them.
  const job = await createCommandJob({
    failRound: null,
    database: rolledBackDatabase(runtime),
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  const first = await pollOf(job, began.executionId, 0, 0);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body, { done: true, waitSeconds: 0 });
  // The row still runs at the first attempt with no release, and the final file exists.
  const lost = await pollRow(began.executionId);
  assert.equal(lost.status, 'running');
  assert.equal(lost.attempt, 0);
  assert.equal(
    await store.exists(
      batchResultsPath(job.jobId, began.executionId, 'pollCommands', 0),
    ),
    true,
  );
  const calls = job.spy.pollCalls.length;
  // The next attempt takes the batch and records the file. The handler runs no second poll.
  job.frame.options.database = frameDatabase(runtime);
  const retry = await pollOf(job, began.executionId, 1, 1);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body, { done: true, waitSeconds: 0 });
  assert.equal(job.spy.pollCalls.length, calls);
  const row = await pollRow(began.executionId);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.attempt, 11);
  assert.equal(row.success_count, 4);
  assert.equal(row.failure_count, 0);
});

test('R3: a completed waiting poll replays at the same round and attempt', async () => {
  const job = await createCommandJob({
    failRound: null,
    poll: settleFirstCommand,
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  const owner = await pollOf(job, began.executionId, 0, 0);
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(owner.body.done, false);
  assert.ok(owner.body.waitSeconds > 0);
  const calls = job.spy.pollCalls.length;
  // The waiting batch keeps its running claim after the request finished. The exact-body replay
  // must read the published round instead of answering 409 `step-busy`.
  const replay = await pollOf(job, began.executionId, 0, 0);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.done, false);
  // The wait is recomputed from the recorded pollAfter, so it never exceeds the lost answer.
  assert.ok(replay.body.waitSeconds > 0);
  assert.ok(replay.body.waitSeconds <= owner.body.waitSeconds);
  assert.equal(job.spy.pollCalls.length, calls);
  const row = await pollRow(began.executionId);
  assert.equal(row.status, 'running');
  assert.equal(row.attempt, 0);
  assert.equal(
    await store.exists(
      batchResultsRoundPath(job.jobId, began.executionId, 'pollCommands', 0, 1),
    ),
    true,
  );
});

/**
 * FX-3 review round 1, R1. `publishPollRound` writes its round file before its count statement. A
 * refused count statement leaves the file on disk and the batch row without its counts. The
 * identical retry repairs the row from the canonical file inside the claim fence, with no second
 * provider poll.
 */
test('FX-3 R1: a round replay repairs counts after its count statement is refused', async () => {
  const items = Array.from({ length: 20 }, (_, index) => `dev-${index + 1}`);
  // The round settles two commands, skips one device, and finds two expired commands.
  const settleFive = (state) => {
    const waiting = state.issued ?? [];
    if (waiting.length !== 20) return settleCommands(state);
    const ids = waiting.map((entry) => Object.keys(entry)[0]);
    return {
      success: ids
        .slice(0, 2)
        .map((id) => ({ [id]: { commandState: 'executed' } })),
      failure: ['skipped', 'expired', 'expired'].map((error, index) => ({
        [ids[index + 2]]: { error },
      })),
      issued: waiting.slice(5),
    };
  };
  const job = await createCommandJob({
    items,
    batchSize: 20,
    failRound: null,
    poll: settleFive,
    database: refuseFirstRecordDatabase(runtime),
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  const issued = await batchOf(job, began.executionId, 'issueCommands', 0, 0);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  // The round file is written, then its count statement is refused: the call answers 503.
  const first = await pollOf(job, began.executionId, 0, 0);
  assert.equal(first.status, 503, JSON.stringify(first.body));
  const roundFile = await store.readJson(
    batchResultsRoundPath(job.jobId, began.executionId, 'pollCommands', 0, 1),
    1_000_000,
  );
  assert.equal(roundFile.success.length, 2);
  assert.equal(roundFile.issued.length, 15);
  const lost = await pollRow(began.executionId);
  assert.equal(lost.status, 'running');
  assert.equal(lost.attempt, 0);
  assert.deepEqual(resultCounts(lost), {
    success: 0,
    failure: 0,
    skipped: 0,
    cancelled: 0,
    unknown: 0,
    expired: 0,
  });
  const calls = job.spy.pollCalls.length;
  // The identical retry reads the round file, repairs the row, and runs no second provider poll.
  const replay = await pollOf(job, began.executionId, 0, 0);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.done, false);
  assert.equal(job.spy.pollCalls.length, calls);
  const repaired = await pollRow(began.executionId);
  assert.equal(repaired.status, 'running');
  assert.equal(repaired.attempt, 0);
  assert.equal(repaired.success_count, roundFile.success.length);
  assert.equal(repaired.failure_count, roundFile.failure.length);
  assert.deepEqual(resultCounts(repaired), {
    success: 2,
    failure: 3,
    skipped: 1,
    cancelled: 0,
    unknown: 0,
    expired: 2,
  });
});

test('R3: a later-batch failure leaves the same-round retry able to finish', async () => {
  const job = await createCommandJob({
    failRound: null,
    batchSize: 2,
    poll: settleFirstCommand,
  });
  const began = await beginJob(job);
  await splitJob(job, began.executionId);
  for (const batch of [0, 1]) {
    const issued = await batchOf(
      job,
      began.executionId,
      'issueCommands',
      batch,
      0,
    );
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
  }
  // Batch 0 publishes its waiting round. The round-file write of batch 1 fails once.
  const write = store.writeJson.bind(store);
  let refused = false;
  store.writeJson = async (path, value, maximum) => {
    if (!refused && path.endsWith('pollCommands/batchResults1.round1.json')) {
      refused = true;
      throw new Error('The store is down.');
    }
    return write(path, value, maximum);
  };
  const first = await pollOf(job, began.executionId, 0, 0);
  assert.equal(first.status, 503, JSON.stringify(first.body));
  assert.equal(
    await store.exists(
      batchResultsRoundPath(job.jobId, began.executionId, 'pollCommands', 0, 1),
    ),
    true,
  );
  const waiting = await pollRow(began.executionId, 0);
  assert.equal(waiting.status, 'running');
  assert.equal(waiting.released_attempt, null);
  const released = await pollRow(began.executionId, 1);
  assert.equal(released.status, 'running');
  assert.equal(released.released_attempt, 0);
  const calls = job.spy.pollCalls.length;
  // The identical retry replays batch 0 and recovers the released batch 1.
  const retry = await pollOf(job, began.executionId, 0, 0);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.done, false);
  assert.deepEqual(
    job.spy.pollCalls.slice(calls).map((call) => call.batch),
    [1],
  );
  assert.equal(
    await store.exists(
      batchResultsRoundPath(job.jobId, began.executionId, 'pollCommands', 1, 1),
    ),
    true,
  );
});

test('Ruling 2: scheduleClaim over HTTP answers the gate and records one overlap skip', async () => {
  const job = await createJob({ items: [echoItem(1)] });
  const scheduleId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
      enabled,kestra_flow_id,created_by)
     VALUES($1,$2,'daily','02:00','America/New_York',
       (clock_timestamp() AT TIME ZONE 'America/New_York')::date,true,$3,$4)`,
    [scheduleId, job.jobId, `schedule-${scheduleId}`, principal],
  );
  const claim = (kestraExecutionId, overrides = {}) =>
    post({
      step: 'scheduleClaim',
      customerId,
      jobId: job.jobId,
      scheduleId,
      kestraExecutionId,
      dueAt: new Date().toISOString(),
      ...overrides,
    });
  const first = await claim(`kestra-${randomUUID()}`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body, { run: true });
  const gone = await claim(`kestra-${randomUUID()}`, {
    scheduleId: randomUUID(),
  });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual(gone.body, { run: false, reason: 'gone' });

  const executionId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
      folder_path)
     VALUES($1,$2,1,'schedule',$3,$4)`,
    [
      executionId,
      job.jobId,
      `kestra-${randomUUID()}`,
      `${job.jobId}/${executionId}`,
    ],
  );
  const overlapId = `kestra-${randomUUID()}`;
  const overlap = await claim(overlapId);
  assert.equal(overlap.status, 200, JSON.stringify(overlap.body));
  assert.deepEqual(overlap.body, { run: false, reason: 'overlap' });
  const repeated = await claim(overlapId);
  assert.deepEqual(repeated.body, { run: false, reason: 'overlap' });
  const skips = await migrator.query(
    'SELECT schedule_id,reason FROM cc.job_schedule_skips WHERE kestra_execution_id=$1',
    [overlapId],
  );
  assert.deepEqual(skips.rows, [
    { schedule_id: scheduleId, reason: 'overlap' },
  ]);
  const total = await migrator.query(
    'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
    [scheduleId],
  );
  assert.equal(total.rows[0].count, 1);

  await migrator.query('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6)', [
    customerId,
    executionId,
    'failed',
    0,
    0,
    'permission-changed',
  ]);
  const after = await claim(`kestra-${randomUUID()}`);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.deepEqual(after.body, { run: true });
});

/** Settle the first issued command of one poll batch and leave the rest waiting. */
function settleFirstCommand(state) {
  const [first, ...rest] = state.issued ?? [];
  if (first === undefined) return settleCommands(state);
  return {
    success: [
      ...state.success,
      { [Object.keys(first)[0]]: { commandState: 'executed' } },
    ],
    failure: state.failure,
    ...(rest.length === 0 ? {} : { issued: rest }),
  };
}

/** One command job, its jobConfig file, and the frame over the command definition. */
async function createCommandJob(over = {}) {
  const jobId = randomUUID();
  const correlationId = randomUUID();
  const items = (over.items ?? ['dev-1', 'dev-2', 'dev-3', 'dev-4']).map(
    (id) => ({ [id]: {} }),
  );
  const batchSize = over.batchSize ?? items.length;
  display += 1;
  await migrator.query(
    `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
      generation,correlation_id,target_count,batch_size,type,workflow,config_path,action)
     VALUES($1,$2,$3,'device-command','devices','accepted',$4,1,$5,$6,$7,'deviceCommand',
       'job_execution_poll',$8,'reboot')`,
    [
      jobId,
      `CMD-${display}`,
      customerId,
      principal,
      correlationId,
      items.length,
      batchSize,
      `${jobId}/jobConfig.json`,
    ],
  );
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'deviceCommand',
      createdBy: principal,
      createdOn: new Date().toISOString(),
      options: { action: 'reboot', roundSize: 2 },
      data: { devices: items },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    1_000_000,
  );
  const spy = {
    sentRounds: [],
    failRound: over.failRound === undefined ? 2 : over.failRound,
    pollCalls: [],
    poll: over.poll,
  };
  const definition = {
    type: 'deviceCommand',
    dataKey: 'devices',
    itemActions: null,
    steps: ['issueCommands', 'pollCommands'],
    pollStep: 'pollCommands',
    resultStep: 'pollCommands',
    handlers: {
      issueCommands: {
        rounds(group) {
          return [group.slice(0, 2), group.slice(2)];
        },
        async sendRound(group) {
          // The failure of the second round lands once, before its send, so the retry sends it.
          if (spy.sentRounds.length + 1 === spy.failRound) {
            spy.failRound = null;
            throw new Error(
              'The fixture round failed after its predecessor landed.',
            );
          }
          spy.sentRounds.push(group.map((item) => Object.keys(item)[0]));
          return {
            success: [],
            failure: [],
            issued: group.map((item) => {
              const id = Object.keys(item)[0];
              return {
                [id]: {
                  commandId: `cmd-${id}`,
                  commandState: 'pending-delivery',
                  observedAt: new Date().toISOString(),
                  pollAfter: new Date(Date.now() + 15_000).toISOString(),
                  pollDeadlineAt: new Date(
                    Date.now() + 7 * 86_400_000,
                  ).toISOString(),
                  pollCount: 0,
                },
              };
            }),
          };
        },
      },
      pollCommands: {
        input: 'issueCommands',
        async poll(state, context) {
          spy.pollCalls.push({
            round: context.round,
            attempt: context.attempt,
            batch: context.batch,
          });
          // Review round 1, R3: a case holds one call inside its handler to model a live owner.
          return await (spy.poll ?? settleCommands)(state, context);
        },
      },
    },
  };
  const frame = new JobStepFrame({
    database: over.database ?? frameDatabase(runtime),
    store,
    types: new Map([['deviceCommand', definition]]),
  });
  runStep = (input, signal) => frame.run(input, signal);
  return {
    jobId,
    customerId,
    correlationId,
    items,
    spy,
    frame,
    identity: { customerId, jobId, correlationId },
  };
}

/** RFC 4122 version 5 over the DNS namespace: the derived ID of one follow-up job. */
function derivedFollowUpId(executionId, type) {
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1')
    .update(namespace)
    .update(`${executionId}:${type}`)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

test(
  'G6 and G7: the followUps hook creates one derived full sync of each type and a replay adds none',
  { timeout: 180_000 },
  async () => {
    await migrator.query(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,'devices:read',$2),($1,'users:read',$2)
       ON CONFLICT DO NOTHING`,
      [principal, '{"kind":"platform"}'],
    );
    try {
      const job = await createJob({
        items: [echoItem(1)],
        batchSize: 1,
        definition: (base) => ({
          ...base,
          followUps: async () => [
            { type: 'deviceFullSync' },
            { type: 'userFullSync' },
          ],
        }),
      });
      const begun = await beginJob(job);
      const { executionId } = begun;
      assert.equal((await splitJob(job, executionId)).status, 200);
      await runBatches(job, executionId, [0]);
      const first = await finalizeJob(job, executionId);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.status, 'completed');
      const deviceId = derivedFollowUpId(executionId, 'deviceFullSync');
      const userId = derivedFollowUpId(executionId, 'userFullSync');
      assert.deepEqual(first.body.followUpJobIds, [deviceId, userId]);
      const rows = (
        await migrator.query(
          `SELECT job_id::text AS "jobId",type,customer_id AS "customerId",
             requested_by::text AS "requestedBy",correlation_id::text AS "correlationId"
           FROM cc.jobs WHERE job_id=ANY($1::uuid[]) ORDER BY type`,
          [[deviceId, userId]],
        )
      ).rows;
      assert.deepEqual(rows, [
        {
          jobId: deviceId,
          type: 'deviceFullSync',
          customerId,
          requestedBy: principal,
          correlationId: job.correlationId,
        },
        {
          jobId: userId,
          type: 'userFullSync',
          customerId,
          requestedBy: principal,
          correlationId: job.correlationId,
        },
      ]);
      for (const [type, id] of [
        ['deviceFullSync', deviceId],
        ['userFullSync', userId],
      ]) {
        const config = await store.readJson(`${id}/jobConfig.json`, 1_000_000);
        assert.equal(config.type, type);
        assert.deepEqual(config.options, {});
        assert.deepEqual(config.data, {});
        assert.equal(config.jobId, id);
        assert.equal(config.customerId, customerId);
        assert.equal(config.correlationId, job.correlationId);
      }
      const second = await finalizeJob(job, executionId);
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.deepEqual(second.body, first.body);
      const count = await one(
        `SELECT count(*)::int AS "count" FROM cc.jobs
         WHERE customer_id=$1 AND type IN ('deviceFullSync','userFullSync')`,
        [customerId],
      );
      assert.equal(count.count, 2);
    } finally {
      await migrator.query(
        `DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='users:read'`,
        [principal],
      );
    }
  },
);

test(
  'audit index: a device write job with one failure writes one row per item with its outcome',
  { timeout: 180_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2, { fail: 'quota' })],
      batchSize: 2,
      roundSize: 2,
      definition: (base) => ({ ...base, entityIndex: {} }),
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.equal(split.status, 200, JSON.stringify(split.body));
    await runBatches(job, executionId, split.body.batches);
    const final = await finalizeJob(job, executionId);
    assert.equal(final.status, 200, JSON.stringify(final.body));
    assert.deepEqual(final.body, {
      status: 'completed-with-errors',
      successCount: 1,
      failureCount: 1,
    });
    const rows = (
      await migrator.query(
        `SELECT item_key AS "itemKey",entity_id AS "entityId",outcome,batch,
           entity_type AS "entityType",job_id::text AS "jobId",actor_id::text AS "actorId"
         FROM cc.entity_job_index WHERE execution_id=$1
         ORDER BY item_key COLLATE "C"`,
        [executionId],
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        itemKey: job.ids[0],
        entityId: job.ids[0],
        outcome: 'succeeded',
        batch: 0,
        entityType: 'device',
        jobId: job.jobId,
        actorId: principal,
      },
      {
        itemKey: job.ids[1],
        entityId: job.ids[1],
        outcome: 'failed',
        batch: 0,
        entityType: 'device',
        jobId: job.jobId,
        actorId: principal,
      },
    ]);
  },
);

test(
  'audit index: a retried finalize adds no row',
  { timeout: 180_000 },
  async () => {
    const job = await createJob({
      items: [echoItem(1), echoItem(2)],
      batchSize: 2,
      roundSize: 2,
      definition: (base) => ({ ...base, entityIndex: {} }),
    });
    const { executionId } = await beginJob(job);
    const split = await splitJob(job, executionId);
    assert.equal(split.status, 200, JSON.stringify(split.body));
    await runBatches(job, executionId, split.body.batches);
    const first = await finalizeJob(job, executionId);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'completed');
    const before = await one(
      'SELECT count(*)::int AS "count" FROM cc.entity_job_index WHERE execution_id=$1',
      [executionId],
    );
    assert.equal(before.count, 2);
    const second = await finalizeJob(job, executionId);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.deepEqual(second.body, first.body);
    const after = await one(
      'SELECT count(*)::int AS "count" FROM cc.entity_job_index WHERE execution_id=$1',
      [executionId],
    );
    assert.equal(after.count, 2);
  },
);

test(
  'a change report run ends completed, writes report.json, and writes no index row',
  { timeout: 180_000 },
  async () => {
    const { changeReportJobTypes } = await import(
      './change-report-job-types.ts'
    );
    const requester = randomUUID();
    await migrator.query(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name)
       VALUES($1,'report-fixture',$2,'Report fixture')`,
      [requester, requester],
    );
    await migrator.query(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,'audit:read','{"kind":"platform"}'::jsonb)`,
      [requester],
    );
    const now = Date.now();
    const older = new Date(now - 60_000).toISOString();
    const newer = new Date(now - 1_000).toISOString();

    const sourceJob1 = randomUUID();
    const sourceExec1 = randomUUID();
    await store.writeJson(
      `${sourceJob1}/jobConfig.json`,
      {
        type: 'deviceUpdate',
        jobId: sourceJob1,
        customerId,
        batchSize: 100,
        correlationId: randomUUID(),
        options: {},
        data: {
          devices: [
            {
              'device-001': {
                annotatedLocation: { before: 'Room 11', requested: 'Room 12' },
                notes: { before: null, requested: 'note' },
              },
            },
          ],
        },
      },
      1_000_000,
    );
    await store.writeJson(
      resultsPath(sourceJob1, sourceExec1),
      {
        jobId: sourceJob1,
        executionId: sourceExec1,
        status: 'completed',
        startedAt: older,
        finishedAt: older,
        success: [
          {
            'device-001': {
              annotatedLocation: 'Room 12',
              notes: 'note',
              observedAt: older,
            },
          },
        ],
        failure: [],
      },
      1_000_000,
    );

    const sourceJob2 = randomUUID();
    const sourceExec2 = randomUUID();
    await store.writeJson(
      `${sourceJob2}/jobConfig.json`,
      {
        type: 'deviceUpdate',
        jobId: sourceJob2,
        customerId,
        batchSize: 100,
        correlationId: randomUUID(),
        options: {},
        data: {
          devices: [
            {
              'device-002': {
                annotatedLocation: { before: 'Room 21', requested: 'Room 22' },
              },
            },
          ],
        },
      },
      1_000_000,
    );
    await store.writeJson(
      batchResultsPath(sourceJob2, sourceExec2, 'verifyApiData', 0),
      {
        success: [],
        failure: [
          {
            'device-002': {
              error: 'permission-denied',
              googleStatus: 403,
              googleReason: 'forbidden',
              observedAt: newer,
            },
          },
        ],
      },
      1_000_000,
    );

    const items = [
      {
        0: {
          jobId: sourceJob2,
          executionId: sourceExec2,
          displayId: 'UPD-900006',
          type: 'deviceUpdate',
          itemKey: 'device-002',
          batch: 0,
          outcome: 'failed',
          recordedAt: newer,
          begunAt: newer,
          actorId: requester,
        },
      },
      {
        1: {
          jobId: sourceJob1,
          executionId: sourceExec1,
          displayId: 'UPD-900005',
          type: 'deviceUpdate',
          itemKey: 'device-001',
          batch: null,
          outcome: 'succeeded',
          recordedAt: older,
          begunAt: older,
          actorId: requester,
        },
      },
    ];
    const jobId = randomUUID();
    const correlationId = randomUUID();
    display += 1;
    const displayId = `RPT-${display}`;
    const batchSize = 1;
    await migrator.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
         requested_by,generation,correlation_id,target_count,batch_size,type,workflow,config_path)
       VALUES($1,$2,$3,'change-report','devices','device','accepted',$4,1,$5,$6,$7,
         'deviceChangeReport','change-report',$8)`,
      [
        jobId,
        displayId,
        customerId,
        requester,
        correlationId,
        items.length,
        batchSize,
        `${jobId}/jobConfig.json`,
      ],
    );
    await store.writeJson(
      `${jobId}/jobConfig.json`,
      {
        type: 'deviceChangeReport',
        jobId,
        customerId,
        batchSize,
        correlationId,
        options: {},
        data: { devices: items },
      },
      1_000_000,
    );
    const frame = new JobStepFrame({
      database: frameDatabase(runtime),
      store,
      types: new Map(
        changeReportJobTypes().map((definition) => [
          definition.type,
          definition,
        ]),
      ),
    });
    runStep = (input, signal) => frame.run(input, signal);
    const job = {
      jobId,
      customerId,
      correlationId,
      identity: { jobId, customerId, correlationId },
    };
    const begin = await beginJob(job);
    const executionId = begin.executionId;
    const split = await splitJob(job, executionId);
    assert.equal(split.status, 200, JSON.stringify(split.body));
    assert.deepEqual(split.body, {
      batches: [0, 1],
      steps: ['readEntityChanges'],
      tail: [],
      after: ['aggregateDataset'],
    });
    for (const batch of split.body.batches) {
      const answer = await batchOf(
        job,
        executionId,
        'readEntityChanges',
        batch,
      );
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    }
    const aggregated = await batchOf(job, executionId, 'aggregateDataset', 0);
    assert.equal(aggregated.status, 200, JSON.stringify(aggregated.body));
    const final = await finalizeJob(job, executionId);
    assert.equal(final.status, 200, JSON.stringify(final.body));
    assert.deepEqual(final.body, {
      status: 'completed',
      successCount: 2,
      failureCount: 0,
    });

    const report = JSON.parse(
      await readFile(
        join(folder, 'jobs', jobId, executionId, 'report.json'),
        'utf8',
      ),
    );
    assert.equal(report.rows.length, 2);
    const [newest, oldest] = report.rows;
    assert.equal(newest.displayId, 'UPD-900006');
    assert.equal(newest.type, 'deviceUpdate');
    assert.equal(newest.actorId, requester);
    assert.equal(newest.time, newer);
    assert.equal(newest.outcome, 'failed');
    assert.equal(newest.before.label, 'Baseline at job creation');
    assert.deepEqual(newest.before.values, {
      annotatedLocation: { state: 'value', value: 'Room 21' },
    });
    assert.deepEqual(newest.after, {
      annotatedLocation: { state: 'unavailable' },
    });
    assert.equal(oldest.displayId, 'UPD-900005');
    assert.equal(oldest.outcome, 'succeeded');
    assert.equal(oldest.time, older);
    assert.deepEqual(oldest.before.values, {
      annotatedLocation: { state: 'value', value: 'Room 11' },
      notes: { state: 'value', value: null },
    });
    assert.deepEqual(oldest.after, {
      annotatedLocation: { state: 'value', value: 'Room 12' },
      notes: { state: 'value', value: 'note' },
    });

    const execution = await executionRow(executionId);
    assert.equal(execution.status, 'completed');
    assert.equal(execution.success_count, 2);
    assert.equal(execution.failure_count, 0);
    const steps = await stepRows(executionId);
    assert.deepEqual(
      steps.map((step) => [
        step.step_name,
        step.status,
        step.batch_count,
        step.batches_done,
      ]),
      [
        ['readEntityChanges', 'succeeded', 2, 2],
        ['aggregateDataset', 'succeeded', 1, 1],
      ],
    );
    const indexed = await one(
      'SELECT count(*)::int AS "count" FROM cc.entity_job_index WHERE execution_id=$1',
      [executionId],
    );
    assert.equal(indexed.count, 0);
  },
);

test(
  'OU access: a scheduled export of a scoped creator skips the outside device on the merged SQL functions',
  { timeout: 180_000 },
  async () => {
    const creatorId = randomUUID();
    const roleId = randomUUID();
    const assignmentId = randomUUID();
    const suffix = randomUUID().slice(0, 8);
    const insideId = `exp-in-${suffix}`;
    const outsideId = `exp-out-${suffix}`;
    const insidePath = '/Schools/North';
    await migrator.query(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name)
       VALUES($1,'job-steps-fixture',$2,'Job steps scoped export creator')`,
      [creatorId, creatorId],
    );
    await migrator.query(
      `INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)`,
      [roleId, `job-steps-export-${suffix}`],
    );
    const collectionId = randomUUID();
    await migrator.query(
      `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name)
       VALUES($1,$2,$3)`,
      [collectionId, customerId, `job-steps-export-${suffix}`],
    );
    await migrator.query(
      `INSERT INTO cc.access_role_actions(role_id,action)
       SELECT $1,action FROM unnest(ARRAY['devices:read','devices:bulk-actions','devices:export']) AS action`,
      [roleId],
    );
    await migrator.query(
      `INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id)
       VALUES($1,$2,$3,$4)`,
      [assignmentId, creatorId, roleId, collectionId],
    );
    await migrator.query(
      `INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id)
       SELECT $1,action,$2,$3
       FROM unnest(ARRAY['devices:read','devices:bulk-actions','devices:export']) AS action`,
      [creatorId, insidePath, assignmentId],
    );
    await migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
       VALUES($1,$2,$3,$4,clock_timestamp()),($1,$5,$6,'/Schools/South',clock_timestamp())`,
      [
        customerId,
        insideId,
        `serial-${insideId}`,
        insidePath,
        outsideId,
        `serial-${outsideId}`,
      ],
    );
    const jobId = randomUUID();
    const correlationId = randomUUID();
    display += 1;
    await migrator.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,correlation_id,target_count,batch_size,type,workflow,config_path,action)
       VALUES($1,$2,$3,'device-export','rows','accepted',$4,1,$5,2,2,'deviceExport',
         'job_execution',$6,'export-devices')`,
      [
        jobId,
        `EXP-${display}`,
        customerId,
        creatorId,
        correlationId,
        `${jobId}/jobConfig.json`,
      ],
    );
    const scheduleId = randomUUID();
    await migrator.query(
      `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
        enabled,kestra_flow_id,created_by)
       VALUES($1,$2,'daily','02:00','America/New_York',
         (clock_timestamp() AT TIME ZONE 'America/New_York')::date,true,$3,$4)`,
      [scheduleId, jobId, `schedule-${scheduleId}`, creatorId],
    );
    await store.writeJson(
      `${jobId}/jobConfig.json`,
      {
        type: 'deviceExport',
        jobId,
        customerId,
        batchSize: 2,
        correlationId,
        options: {
          purpose: 'edit',
          format: 'csv',
          columns: [],
          sort: { field: 'serialNumber', direction: 'asc' },
          driveSubject: null,
        },
        data: { devices: [{ [insideId]: {} }, { [outsideId]: {} }] },
      },
      1_000_000,
    );
    const recorded = [];
    const recording = {
      query(text, values) {
        recorded.push({ text, values });
        return runtime.query(text, values);
      },
      async connect() {
        const client = await runtime.connect();
        return {
          query(text, values) {
            recorded.push({ text, values });
            return client.query(text, values);
          },
          release() {
            client.release();
          },
        };
      },
    };
    const [definition] = exportJobTypes({
      database: { query: (text, values) => recording.query(text, values) },
      drive: async () => {
        throw new Error('The CSV export opens no Sheet.');
      },
    });
    const frame = new JobStepFrame({
      database: frameDatabase(recording),
      store,
      types: new Map([['deviceExport', definition]]),
    });
    runStep = (input, signal) => frame.run(input, signal);
    const call = async (body) => {
      const answer = await post({
        jobId,
        customerId,
        correlationId,
        ...body,
      });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    const begun = await call({
      step: 'begin',
      trigger: 'schedule',
      kestraExecutionId: `kestra-${randomUUID()}`,
    });
    const executionId = begun.executionId;
    await call({ step: 'split', executionId });
    const built = await call({
      step: 'buildExport',
      executionId,
      batch: 0,
      attempt: 0,
    });
    assert.equal(built.outcome, 'succeeded');
    assert.equal(built.successCount, 1);
    assert.equal(built.failureCount, 1);
    const aggregated = await call({
      step: 'aggregateDataset',
      executionId,
      batch: 0,
      attempt: 0,
    });
    assert.equal(aggregated.outcome, 'succeeded');
    assert.equal(aggregated.successCount, 1);
    const finalized = await call({ step: 'finalize', executionId });
    assert.equal(finalized.status, 'completed-with-errors');
    assert.equal(finalized.successCount, 1);
    assert.equal(finalized.failureCount, 1);
    const execution = await executionRow(executionId);
    assert.equal(execution.trigger, 'schedule');
    assert.equal(execution.run_subject, creatorId);
    assert.equal(execution.status, 'completed-with-errors');
    assert.equal(execution.success_count, 1);
    assert.equal(execution.failure_count, 1);
    assert.equal(execution.skipped_count, 1);
    assert.equal(execution.failure, 'permission-changed');
    const batch = await one(
      `SELECT success_count,failure_count,skipped_count,status
       FROM cc.job_execution_batches
       WHERE execution_id=$1 AND step_name='buildExport' AND batch=0`,
      [executionId],
    );
    assert.deepEqual(batch, {
      success_count: 1,
      failure_count: 1,
      skipped_count: 1,
      status: 'succeeded',
    });
    assert.equal(
      (
        await one('SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1', [
          jobId,
        ])
      ).target_org_unit_paths,
      null,
      'a null target path list stays null',
    );
    const screens = recorded.filter((entry) =>
      String(entry.text).includes('cc.screen_job_batch_scope'),
    );
    assert.equal(screens.length >= 2, true);
    assert.deepEqual(JSON.parse(screens[0].values[2]), [
      {
        id: insideId,
        entity: 'device',
        actions: ['devices:read', 'devices:bulk-actions', 'devices:export'],
      },
      {
        id: outsideId,
        entity: 'device',
        actions: ['devices:read', 'devices:bulk-actions', 'devices:export'],
      },
    ]);
    assert.equal(
      JSON.parse(screens[0].values[2]).every(
        (item) => !Object.hasOwn(item, 'path'),
      ),
      true,
      'an export item has no recorded path',
    );
    assert.deepEqual(
      JSON.parse(screens[1].values[2]).map((item) => item.id),
      [insideId],
      'the finish screen reads the sent item only',
    );
    const finish = recorded.find(
      (entry) =>
        String(entry.text).includes('cc.finish_job_execution_batch') &&
        entry.values?.[2] === 'buildExport',
    );
    assert.deepEqual(finish.values, [
      customerId,
      executionId,
      'buildExport',
      0,
      0,
      'succeeded',
      1,
      1,
      1,
      [insidePath],
      0,
      0,
      0,
    ]);
    const finalCall = recorded.find((entry) =>
      String(entry.text).includes('cc.finalize_job_execution'),
    );
    assert.deepEqual(finalCall.values, [
      customerId,
      executionId,
      'completed-with-errors',
      1,
      1,
      'permission-changed',
      1,
      0,
      0,
      0,
    ]);
  },
);
