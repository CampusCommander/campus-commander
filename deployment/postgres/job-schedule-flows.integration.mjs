import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import 'reflect-metadata';
import { migrate } from './index.mjs';

/**
 * The production schedule adapter, its statement deadlines, and the R1 delete race (review round 1
 * R1 and R3). The suite runs the real JobSchedulesService, OrchestrationService, and
 * DatabaseService over a fresh migrated database against a local Kestra double. Pools use the
 * production option values, including the 5000 ms idle-in-transaction deadline.
 */
export async function qualifyJobScheduleFlows({
  migrator: sharedMigrator,
  issuer,
  password,
}) {
  const results = [];
  const failures = [];
  const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;
  const options = (user, database) => ({
    host: sharedMigrator.connectionParameters.host,
    port: sharedMigrator.connectionParameters.port,
    user,
    database,
    password,
    connectionTimeoutMillis: 5000,
  });
  const fixtureName = `cc-schedflow-${randomUUID()}`;
  const databaseAdmin = new pg.Client(options('postgres', 'postgres'));
  await databaseAdmin.connect();
  await databaseAdmin.query(
    `CREATE DATABASE ${quote(fixtureName)} OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
  );
  await databaseAdmin.query(
    `GRANT CONNECT ON DATABASE ${quote(fixtureName)} TO "cc-app"`,
  );
  const migrator = new pg.Client(options('cc-migrator', fixtureName));
  await migrator.connect();
  await migrate(migrator, { runtimeRole: 'cc-app' });
  assert.equal(
    (
      await migrator.query(
        'SELECT count(*)::int AS count FROM cc.application_principals',
      )
    ).rows[0].count,
    0,
    'a fresh migration leaves no application principal before administrator enrollment',
  );
  const closeFixture = async () => {
    await migrator.end().catch(() => undefined);
    await databaseAdmin
      .query(`DROP DATABASE IF EXISTS ${quote(fixtureName)} WITH (FORCE)`)
      .catch(() => undefined);
    await databaseAdmin.end().catch(() => undefined);
  };
  process.stderr.write(`fixture database ${fixtureName}\n`);

  const customer = 'C0schedflowfx';
  const actor = randomUUID();
  const session = { identity: { id: actor, permissionVersion: 1 } };
  await migrator.query(
    'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
    [actor, issuer, `schedflow-${randomUUID()}`, 'Schedule flow requester'],
  );
  await migrator.query(
    `INSERT INTO cc.application_grants(principal_id,action,scope)
     SELECT $1,action,$2 FROM unnest(ARRAY['devices:read','devices:bulk-actions','devices:write']) AS action`,
    [actor, JSON.stringify({ kind: 'district', customerId: customer })],
  );
  const credential = randomUUID();
  await migrator.query(
    'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
    [credential, customer, '123456', 'admin@example.org'],
  );
  await migrator.query(
    `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
     VALUES($1,$2,1,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
    [
      customer,
      credential,
      JSON.stringify({
        customerId: customer,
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
      actor,
    ],
  );
  let display = 970000;
  const makeJob = async () => {
    const jobId = randomUUID();
    display += 1;
    const displayId = `UPD-${display}`;
    await migrator.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,correlation_id,target_count,type,workflow,config_path,action)
       VALUES($1,$2,$3,'device-update','all-devices','device','accepted',$4,1,$5,NULL,
        'deviceUpdate','device_update',$6,'annotated-location')`,
      [
        jobId,
        displayId,
        customer,
        actor,
        randomUUID(),
        `${jobId}/jobConfig.json`,
      ],
    );
    return { jobId, displayId };
  };
  const body = (runTime) => ({
    frequency: 'daily',
    runTime,
    timeZone: 'America/New_York',
    startDate: '2026-12-01',
  });
  const api = await (async () => {
    const module = (path) =>
      import(pathToFileURL(resolve(process.cwd(), path)).href);
    const database = await module('api/src/app/database/database.service.ts');
    const orchestration = await module(
      'api/src/app/orchestration/orchestration.service.ts',
    );
    const schedules = await module('api/src/app/jobs/job-schedules.ts');
    return {
      DatabaseService: database.DatabaseService,
      OrchestrationService: orchestration.OrchestrationService,
      JobSchedulesService: schedules.JobSchedulesService,
    };
  })();

  const configurationFor = (kestraUrl) => ({
    deployment: {
      phase: 3,
      artifacts: { location: '/tmp/schedule-flow-artifacts' },
      services: {
        kestra: {
          endpoint: {
            url: kestraUrl,
            tls: { mode: 'disabled' },
          },
          authSecretRef: { provider: 'file', path: '/unused' },
        },
      },
    },
    jobBatchConcurrency: null,
    secret: () =>
      Buffer.from(JSON.stringify({ username: 'stub', password: 'stub' })),
  });

  /** The real adapter with the production pool option values. */
  const productionFor = (kestraUrl) => {
    const configuration = configurationFor(kestraUrl);
    const connectionErrors = [];
    const database = new api.DatabaseService({ deployment: undefined });
    database.pool = new pg.Pool({
      host: sharedMigrator.connectionParameters.host,
      port: sharedMigrator.connectionParameters.port,
      database: fixtureName,
      user: 'cc-app',
      password,
      max: 4,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      query_timeout: 5000,
      idle_in_transaction_session_timeout: 5000,
      application_name: 'campus-commander-api',
    });
    database.pool.on('error', (error) => connectionErrors.push(error));
    database.pool.on('connect', (client) =>
      client.on('error', (error) => connectionErrors.push(error)),
    );
    const orchestration = new api.OrchestrationService(configuration);
    const service = new api.JobSchedulesService(
      configuration,
      database,
      undefined,
      orchestration,
    );
    return {
      configuration,
      database,
      orchestration,
      service,
      connectionErrors,
    };
  };

  /** Local Kestra double. It stores schedule flow sources and exposes delays and holds. */
  const kestraDouble = async ({ onDelete, onPost, onGet } = {}) => {
    const flows = new Map();
    const requests = [];
    const failDelete = new Set();
    const server = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', async () => {
        const text = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: request.method, url: request.url, text });
        try {
          const flowPath = '/api/v1/main/flows/campus.application/';
          if (request.method === 'GET' && request.url.startsWith(flowPath)) {
            const id = decodeURIComponent(
              request.url.split('?')[0].slice(flowPath.length),
            );
            if (!flows.has(id)) {
              response.writeHead(404, { 'content-type': 'application/json' });
              response.end('{}');
              return;
            }
            const source = flows.get(id);
            if (onGet) await onGet({ id, source });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                id,
                namespace: 'campus.application',
                revision: 1,
                source,
              }),
            );
            return;
          }
          if (
            request.method === 'POST' &&
            request.url === '/api/v1/main/flows'
          ) {
            let document;
            try {
              document = JSON.parse(text);
            } catch {
              document = undefined;
            }
            const id =
              document?.id ??
              text.match(/^id:\s*([a-z0-9_-]+)\s*$/m)?.[1] ??
              `flow-${requests.length}`;
            if (document) flows.set(id, text);
            if (onPost) await onPost({ id, text, document });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ id }));
            return;
          }
          if (request.method === 'PUT' && request.url.startsWith(flowPath)) {
            const id = decodeURIComponent(request.url.slice(flowPath.length));
            flows.set(id, text);
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end('{}');
            return;
          }
          if (request.method === 'DELETE' && request.url.startsWith(flowPath)) {
            const id = decodeURIComponent(request.url.slice(flowPath.length));
            if (onDelete) await onDelete({ id });
            if (failDelete.has(id)) {
              response.writeHead(500);
              response.end();
              return;
            }
            if (flows.delete(id)) {
              response.writeHead(204);
              response.end();
            } else {
              response.writeHead(404, { 'content-type': 'application/json' });
              response.end('{}');
            }
            return;
          }
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end('{}');
        } catch {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        }
      });
    });
    await new Promise((ready, failed) => {
      server.once('error', failed);
      server.listen(0, '127.0.0.1', ready);
    });
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      flows,
      requests,
      failDelete,
      close: () => new Promise((done) => server.close(() => done())),
    };
  };

  const statusOf = (error) =>
    typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
  /** Keep a failure outcome so an earlier assertion cannot surface an unhandled rejection. */
  const outcomeOf = (promise) =>
    promise.then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
  /** Bound each test gate so a missing cleanup call fails the named check instead of hanging. */
  const waitFor = (promise, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, fail) => {
        timer = setTimeout(() => fail(new Error(`Timed out: ${label}`)), 5000);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  /** Terminate the one API transaction that waits after its SQL writer. */
  const terminateIdle = async (needle) => {
    const blocked = await databaseAdmin.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname=$1 AND application_name='campus-commander-api'
          AND state='idle in transaction'
          AND query LIKE $2`,
      [fixtureName, `%${needle}%`],
    );
    assert.equal(blocked.rows.length, 1);
    const pid = blocked.rows[0].pid;
    const terminated = await databaseAdmin.query(
      'SELECT pg_terminate_backend($1) AS done',
      [pid],
    );
    assert.equal(terminated.rows[0].done, true);
    for (let tries = 0; tries < 100; tries += 1) {
      const alive = await migrator.query(
        'SELECT 1 FROM pg_stat_activity WHERE pid=$1',
        [pid],
      );
      if (alive.rows.length === 0) break;
      await sleep(50);
    }
  };

  const check = async (name, run) => {
    try {
      await run();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message} [${(
          error.stack ?? ''
        )
          .split('\n')
          .slice(1, 4)
          .map((line) => line.trim())
          .join(' | ')}]`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  try {
    await check(
      'R1 concurrent delete and recreate uses the schedule identity of the locked writer',
      async () => {
        const job = await makeJob();
        const stub = await kestraDouble();
        const first = productionFor(stub.url);
        const second = productionFor(stub.url);
        try {
          const created = await first.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          const scheduleA = created.scheduleId;
          let enteredReady;
          const entered = new Promise((ready) => (enteredReady = ready));
          let releaseReady;
          const release = new Promise((ready) => (releaseReady = ready));
          const gatedDatabase = {
            connection: first.database.connection,
            transaction: (run, transactionOptions) =>
              first.database.transaction(async (client) => {
                let paused = false;
                return await run({
                  query: async (text, values) => {
                    const answer = await client.query(text, values);
                    if (
                      !paused &&
                      /cc\.(read_job_schedule|delete_job_schedule)\b/.test(text)
                    ) {
                      paused = true;
                      enteredReady();
                      await release;
                    }
                    return answer;
                  },
                });
              }, transactionOptions),
          };
          const gatedFirst = new api.JobSchedulesService(
            first.configuration,
            gatedDatabase,
            undefined,
            first.orchestration,
          );
          const firstRemove = gatedFirst.remove(
            session,
            customer,
            job.displayId,
            randomUUID(),
          );
          await entered;
          const secondRemove = second.service.remove(
            session,
            customer,
            job.displayId,
            randomUUID(),
          );
          let secondSettled = false;
          secondRemove.then(
            () => (secondSettled = true),
            () => (secondSettled = true),
          );
          await sleep(100);
          let replacement;
          if (!secondSettled) {
            releaseReady();
            await firstRemove;
            await assert.rejects(
              secondRemove,
              (error) => statusOf(error) === 404,
            );
            replacement = await second.service.create(
              session,
              customer,
              job.displayId,
              body('10:00'),
              randomUUID(),
            );
          } else {
            await secondRemove;
            replacement = await second.service.create(
              session,
              customer,
              job.displayId,
              body('10:00'),
              randomUUID(),
            );
            releaseReady();
            await firstRemove;
          }
          const stored = await first.service.read(
            session,
            customer,
            job.displayId,
          );
          assert.equal(stored?.scheduleId, replacement.scheduleId);
          assert.equal(stub.flows.has(`schedule-${scheduleA}`), false);
          assert.equal(
            stub.flows.has(`schedule-${replacement.scheduleId}`),
            true,
          );
        } finally {
          await Promise.allSettled([
            first.database.onApplicationShutdown(),
            second.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'ordinary deletion removes the row and flow, and a flow DELETE fault rolls back',
      async () => {
        const job = await makeJob();
        const stub = await kestraDouble();
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          const flowId = `schedule-${created.scheduleId}`;
          assert.equal(stub.flows.has(flowId), true);
          stub.failDelete.add(flowId);
          await assert.rejects(
            production.service.remove(
              session,
              customer,
              job.displayId,
              randomUUID(),
            ),
            (error) => statusOf(error) === 503,
          );
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              ?.scheduleId,
            created.scheduleId,
          );
          assert.equal(stub.flows.has(flowId), true);
          stub.failDelete.delete(flowId);
          assert.equal(
            await production.service.remove(
              session,
              customer,
              job.displayId,
              randomUUID(),
            ),
            null,
          );
          assert.equal(
            await production.service.read(session, customer, job.displayId),
            null,
          );
          assert.equal(stub.flows.has(flowId), false);
        } finally {
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'a slow change keeps the job lock past the production idle deadline and restores the default',
      async () => {
        const job = await makeJob();
        let flowId;
        let delayedDelete = false;
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        const stub = await kestraDouble({
          onDelete: async ({ id }) => {
            if (id === flowId && !delayedDelete) {
              delayedDelete = true;
              await sleep(2700);
            }
          },
          onPost: async ({ id, text }) => {
            if (id === flowId && text.includes('0 10 * * *')) {
              postEnteredReady();
              await sleep(2400);
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          flowId = `schedule-${created.scheduleId}`;
          const started = Date.now();
          const slow = production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            randomUUID(),
          );
          await postEntered;
          let secondSettled = false;
          const second = production.service.change(
            session,
            customer,
            job.displayId,
            body('11:00'),
            randomUUID(),
          );
          second.then(
            () => (secondSettled = true),
            () => (secondSettled = true),
          );
          await sleep(200);
          assert.equal(
            secondSettled,
            false,
            'second change waited for the job lock',
          );
          const [slowAnswer, secondAnswer] = await Promise.all([slow, second]);
          assert.equal(slowAnswer.runTime, '10:00');
          assert.equal(secondAnswer.runTime, '11:00');
          assert.ok(
            Date.now() - started >= 5000,
            'the slow change exceeded the pool idle deadline',
          );
          const stored = await production.service.read(
            session,
            customer,
            job.displayId,
          );
          assert.equal(stored.runTime, '11:00');
          assert.match(stub.flows.get(flowId), /"cron": "0 11 \* \* \*"/);
          const deadlineAfterCommit = async (label) => {
            const before = production.connectionErrors.length;
            const shown = await production.database.transaction(
              async (client) =>
                (await client.query('SHOW idle_in_transaction_session_timeout'))
                  .rows[0].idle_in_transaction_session_timeout,
            );
            assert.equal(shown, '5s', `${label}: pool deadline changed`);
            const began = Date.now();
            await assert.rejects(
              () =>
                production.database.transaction(async (client) => {
                  await client.query('SELECT 1');
                  await sleep(5400);
                  await client.query('SELECT 1');
                }),
              (error) =>
                error?.code === '25P03' ||
                /not queryable|connection/i.test(String(error?.message)),
            );
            assert.ok(Date.now() - began >= 5000, `${label}: no idle expiry`);
            assert.ok(
              production.connectionErrors
                .slice(before)
                .some((error) => error.code === '25P03'),
              `${label}: no 25P03 client error`,
            );
          };
          await deadlineAfterCommit('after commit');
          stub.failDelete.add(flowId);
          await assert.rejects(
            production.service.change(
              session,
              customer,
              job.displayId,
              body('12:00'),
              randomUUID(),
            ),
            (error) => statusOf(error) === 503,
          );
          stub.failDelete.delete(flowId);
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              .runTime,
            '11:00',
          );
          await deadlineAfterCommit('after rollback');
        } finally {
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'cleanup after a failed older change preserves the newer successful flow',
      async () => {
        const job = await makeJob();
        let flowId;
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        let releaseReady;
        const release = new Promise((ready) => (releaseReady = ready));
        const stub = await kestraDouble({
          onPost: async ({ id, text }) => {
            if (id === flowId && text.includes('0 10 * * *')) {
              postEnteredReady();
              await release;
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          flowId = `schedule-${created.scheduleId}`;
          const older = production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            randomUUID(),
          );
          await postEntered;
          assert.match(stub.flows.get(flowId), /"cron": "0 10 \* \* \*"/);
          const blocked = await databaseAdmin.query(
            `SELECT pid FROM pg_stat_activity
              WHERE datname=$1 AND application_name='campus-commander-api'
                AND state='idle in transaction'
                AND query LIKE '%change_job_schedule%'`,
            [fixtureName],
          );
          assert.equal(blocked.rows.length, 1);
          const pid = blocked.rows[0].pid;
          const terminated = await databaseAdmin.query(
            'SELECT pg_terminate_backend($1) AS done',
            [pid],
          );
          assert.equal(terminated.rows[0].done, true);
          for (let tries = 0; tries < 100; tries += 1) {
            const alive = await migrator.query(
              'SELECT 1 FROM pg_stat_activity WHERE pid=$1',
              [pid],
            );
            if (alive.rows.length === 0) break;
            await sleep(50);
          }
          const newer = await production.service.change(
            session,
            customer,
            job.displayId,
            body('12:00'),
            randomUUID(),
          );
          assert.equal(newer.runTime, '12:00');
          releaseReady();
          await assert.rejects(older, (error) => statusOf(error) === 503);
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              .runTime,
            '12:00',
          );
          const preserved = stub.flows.get(flowId);
          assert.equal(
            typeof preserved,
            'string',
            'The newer successful flow must remain after the older change fails.',
          );
          assert.match(preserved, /"cron": "0 12 \* \* \*"/);
        } finally {
          if (releaseReady) releaseReady();
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'cleanup after a failed create deletes its uploaded flow',
      async () => {
        const job = await makeJob();
        let flowId;
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        let releaseReady;
        const release = new Promise((ready) => (releaseReady = ready));
        const stub = await kestraDouble({
          onPost: async ({ id, text }) => {
            if (text.includes('"cron": "0 10 * * *"')) {
              flowId = id;
              postEnteredReady();
              await release;
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const creating = production.service.create(
            session,
            customer,
            job.displayId,
            body('10:00'),
            randomUUID(),
          );
          const creatingOutcome = outcomeOf(creating);
          await waitFor(postEntered, 'create upload');
          assert.equal(stub.flows.has(flowId), true);
          await terminateIdle('create_job_schedule');
          releaseReady();
          const answer = await creatingOutcome;
          assert.equal(answer.ok, false);
          assert.equal(statusOf(answer.error), 503);
          assert.equal(
            stub.flows.has(flowId),
            false,
            'Ordinary failed-commit cleanup deletes its own flow.',
          );
          assert.equal(
            await production.service.read(session, customer, job.displayId),
            null,
          );
        } finally {
          if (releaseReady) releaseReady();
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'cleanup after a failed older change preserves a flow replaced after its source capture',
      async () => {
        const job = await makeJob();
        let flowId;
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        let releasePostReady;
        const releasePost = new Promise((ready) => (releasePostReady = ready));
        let getEnteredReady;
        const getEntered = new Promise((ready) => (getEnteredReady = ready));
        let releaseGetReady;
        const releaseGet = new Promise((ready) => (releaseGetReady = ready));
        let getHeld = false;
        const stub = await kestraDouble({
          onPost: async ({ id, text }) => {
            if (
              flowId !== undefined &&
              id === flowId &&
              text.includes('"cron": "0 10 * * *"')
            ) {
              postEnteredReady();
              await releasePost;
            }
          },
          onGet: async ({ id, source }) => {
            if (
              id === flowId &&
              !getHeld &&
              source.includes('"cron": "0 10 * * *"')
            ) {
              getHeld = true;
              getEnteredReady();
              await releaseGet;
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          flowId = `schedule-${created.scheduleId}`;
          const older = production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            randomUUID(),
          );
          const olderOutcome = outcomeOf(older);
          await waitFor(postEntered, 'older change upload');
          await terminateIdle('change_job_schedule');
          releasePostReady();
          await waitFor(getEntered, 'cleanup source GET');
          const newer = await production.service.change(
            session,
            customer,
            job.displayId,
            body('12:00'),
            randomUUID(),
          );
          assert.equal(newer.runTime, '12:00');
          assert.match(
            stub.flows.get(flowId),
            /"cron": "0 12 \* \* \*"/,
            'The newer change commits while the cleanup source check waits.',
          );
          releaseGetReady();
          const olderAnswer = await olderOutcome;
          assert.equal(olderAnswer.ok, false);
          assert.equal(statusOf(olderAnswer.error), 503);
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              .runTime,
            '12:00',
          );
          const preserved = stub.flows.get(flowId);
          assert.equal(
            typeof preserved,
            'string',
            'The newer successful flow must remain after the older cleanup.',
          );
          assert.match(preserved, /"cron": "0 12 \* \* \*"/);
        } finally {
          if (releasePostReady) releasePostReady();
          if (releaseGetReady) releaseGetReady();
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'cleanup preserves an identical-rule replacement with the same correlation input',
      async () => {
        const job = await makeJob();
        let flowId;
        const correlation = randomUUID();
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        let releasePostReady;
        const releasePost = new Promise((ready) => (releasePostReady = ready));
        let getEnteredReady;
        const getEntered = new Promise((ready) => (getEnteredReady = ready));
        let releaseGetReady;
        const releaseGet = new Promise((ready) => (releaseGetReady = ready));
        let holdOlder = true;
        let holdGet = false;
        let getHeld = false;
        let olderDocument;
        let newerDocument;
        const stub = await kestraDouble({
          onPost: async ({ id, text }) => {
            if (
              flowId !== undefined &&
              id === flowId &&
              text.includes('"cron": "0 10 * * *"')
            ) {
              if (holdOlder) {
                holdOlder = false;
                olderDocument = text;
                postEnteredReady();
                await releasePost;
              } else {
                newerDocument = text;
              }
            }
          },
          onGet: async ({ id }) => {
            if (id === flowId && holdGet && !getHeld) {
              getHeld = true;
              getEnteredReady();
              await releaseGet;
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          flowId = `schedule-${created.scheduleId}`;
          const older = production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            correlation,
          );
          const olderOutcome = outcomeOf(older);
          await waitFor(postEntered, 'older change upload');
          await terminateIdle('change_job_schedule');
          holdGet = true;
          releasePostReady();
          await waitFor(getEntered, 'cleanup source GET');
          const newer = await production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            correlation,
          );
          assert.equal(newer.runTime, '10:00');
          assert.equal(typeof newerDocument, 'string');
          const olderFlow = JSON.parse(olderDocument);
          const newerFlow = JSON.parse(newerDocument);
          for (const flow of [olderFlow, newerFlow])
            assert.equal(
              flow.tasks[1].then[0].inputs.correlationId,
              correlation,
            );
          assert.notEqual(
            olderFlow.labels['cc.operation'],
            newerFlow.labels['cc.operation'],
            'Each upload carries its own operation identity.',
          );
          assert.equal(stub.flows.get(flowId), newerDocument);
          releaseGetReady();
          const olderAnswer = await olderOutcome;
          assert.equal(olderAnswer.ok, false);
          assert.equal(statusOf(olderAnswer.error), 503);
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              .runTime,
            '10:00',
          );
          assert.equal(
            stub.flows.get(flowId),
            newerDocument,
            'The newer identical-rule flow must remain after the older cleanup.',
          );
        } finally {
          if (releasePostReady) releasePostReady();
          if (releaseGetReady) releaseGetReady();
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );

    await check(
      'cleanup serializes its locked source check and delete with a newer change',
      async () => {
        const job = await makeJob();
        let flowId;
        let postEnteredReady;
        const postEntered = new Promise((ready) => (postEnteredReady = ready));
        let releasePostReady;
        const releasePost = new Promise((ready) => (releasePostReady = ready));
        let secondGetEnteredReady;
        const secondGetEntered = new Promise(
          (ready) => (secondGetEnteredReady = ready),
        );
        let releaseSecondGetReady;
        const releaseSecondGet = new Promise(
          (ready) => (releaseSecondGetReady = ready),
        );
        let getCount = 0;
        const stub = await kestraDouble({
          onPost: async ({ id, text }) => {
            if (
              flowId !== undefined &&
              id === flowId &&
              text.includes('"cron": "0 10 * * *"')
            ) {
              postEnteredReady();
              await releasePost;
            }
          },
          onGet: async ({ id }) => {
            if (id === flowId) {
              getCount += 1;
              if (getCount === 2) {
                secondGetEnteredReady();
                await releaseSecondGet;
              }
            }
          },
        });
        const production = productionFor(stub.url);
        try {
          const created = await production.service.create(
            session,
            customer,
            job.displayId,
            body('09:00'),
            randomUUID(),
          );
          flowId = `schedule-${created.scheduleId}`;
          const older = production.service.change(
            session,
            customer,
            job.displayId,
            body('10:00'),
            randomUUID(),
          );
          const olderOutcome = outcomeOf(older);
          await waitFor(postEntered, 'older change upload');
          await terminateIdle('change_job_schedule');
          releasePostReady();
          await waitFor(secondGetEntered, 'cleanup locked source GET');
          let newerSettled = false;
          const newer = production.service.change(
            session,
            customer,
            job.displayId,
            body('12:00'),
            randomUUID(),
          );
          const newerOutcome = outcomeOf(newer);
          newer.then(
            () => (newerSettled = true),
            () => (newerSettled = true),
          );
          await sleep(200);
          assert.equal(
            newerSettled,
            false,
            'The newer change waits for the cleanup job lock.',
          );
          releaseSecondGetReady();
          const [olderResult, newerResult] = await Promise.all([
            olderOutcome,
            newerOutcome,
          ]);
          assert.equal(olderResult.ok, false);
          assert.equal(statusOf(olderResult.error), 503);
          assert.equal(newerResult.ok, true);
          assert.equal(newerResult.value.runTime, '12:00');
          assert.equal(
            (await production.service.read(session, customer, job.displayId))
              .runTime,
            '12:00',
          );
          const preserved = stub.flows.get(flowId);
          assert.equal(
            typeof preserved,
            'string',
            'The newer successful flow must remain after the serialized cleanup.',
          );
          assert.match(preserved, /"cron": "0 12 \* \* \*"/);
        } finally {
          if (releasePostReady) releasePostReady();
          if (releaseSecondGetReady) releaseSecondGetReady();
          await Promise.allSettled([
            production.database.onApplicationShutdown(),
            stub.close(),
          ]);
        }
      },
    );
  } finally {
    await closeFixture();
  }
  if (failures.length > 0)
    throw new Error(
      `job schedule flows: ${failures.length} failing checks: ${failures.join(', ')}`,
    );
  return results;
}
