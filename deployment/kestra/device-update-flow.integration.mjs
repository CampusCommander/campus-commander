import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { kestraImage, postgresImage } from '../profiles/all-docker/render.mjs';
import '../../libs/application-contracts/test-register.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL?.includes('/api/src/')) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        /* An explicit extension or a non-file specifier takes the default path. */
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.includes('/api/src/') && url.endsWith('.ts')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});
const { scheduleFlowDocument, scheduleFlowId } = await import(
  '../../api/src/app/jobs/job-schedule-flow.ts'
);
const { OrchestrationService } = await import(
  '../../api/src/app/orchestration/orchestration.service.ts'
);
const { JobService } = await import('../../api/src/app/jobs/job-service.ts');

/**
 * Runs the device update flows on the pinned Kestra version against a stub
 * dispatch endpoint. The design section 8.3 P1 test. The run against the real
 * worker belongs to card P2.
 */
const flows = [
  'job-execution-poll.yaml',
  'job-execution-batch.yaml',
  'job-execution.yaml',
  'job-finalize.yaml',
  'job-detail-expiry.yaml',
];
const runtime = JSON.parse(
  await readFile('deployment/kestra/runtime.json', 'utf8'),
);
const terminal = new Set([
  'SUCCESS',
  'WARNING',
  'FAILED',
  'KILLED',
  'CANCELLED',
]);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const nodeImage = (
  await readFile('deployment/images/api.Dockerfile', 'utf8')
).match(/^FROM (node:\S+)/m)[1];

async function flowSource(name) {
  try {
    return await readFile(`deployment/kestra/${name}`, 'utf8');
  } catch {
    assert.fail(`deployment/kestra/${name} is missing.`);
  }
}

async function waitFor(readiness, label, attempts = 360, diagnostics) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const value = await readiness();
      if (value) return value;
    } catch {
      /* Retry bounded startup. */
    }
    await delay(500);
  }
  const detail = diagnostics ? `\n${diagnostics()}` : '';
  assert.fail(`${label} did not become ready.${detail}`);
}

let fixture = null;
after(async () => {
  await fixture?.stop();
});

async function startFixture() {
  for (const image of [kestraImage, postgresImage, nodeImage]) {
    try {
      docker('image', 'inspect', image);
    } catch {
      assert.fail(`The required image is missing: ${image}`);
    }
  }
  const runId = `ccp1-${randomBytes(4).toString('hex')}`;
  const card = process.env.HERMES_KANBAN_TASK ?? 'cc-card-unset';
  const directory = await mkdtemp(join(tmpdir(), 'ccp1-device-update-'));
  const runtime = join(directory, 'kestra-runtime');
  const storage = join(directory, 'kestra-storage');
  const stubDirectory = join(directory, 'stub');
  await mkdir(runtime, { mode: 0o700 });
  await mkdir(storage, { mode: 0o700 });
  await mkdir(stubDirectory, { mode: 0o700 });
  const network = `${runId}-network`;
  const postgres = `${runId}-postgres`;
  const kestra = `${runId}-kestra`;
  const stub = `${runId}-stub`;
  const names = [stub, kestra, postgres];
  const danglingBefore = docker('volume', 'ls', '-q', '-f', 'dangling=true')
    .split('\n')
    .filter(Boolean).length;
  const dispatchSecret = randomBytes(24).toString('base64url');
  const databasePassword = randomBytes(24).toString('hex');
  const auth = {
    username: 'p1-device-update@example.invalid',
    password: `A1${randomBytes(12).toString('base64url')}`,
  };
  const authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
  await writeFile(join(directory, 'auth.json'), JSON.stringify(auth), {
    mode: 0o600,
  });
  await writeFile(join(directory, 'database-password'), databasePassword, {
    mode: 0o600,
  });
  await writeFile(join(directory, 'dispatch-secret'), dispatchSecret, {
    mode: 0o600,
  });
  let origin;
  let stubOrigin;
  const stop = async () => {
    for (const name of names) {
      try {
        // A declared volume leaves an anonymous volume without --volumes.
        docker('rm', '-f', '--volumes', name);
      } catch {
        /* The container did not start. */
      }
    }
    try {
      docker('network', 'rm', network);
    } catch {
      /* The network was not created. */
    }
    await rm(directory, { recursive: true, force: true });
  };
  try {
    docker('network', 'create', '--label', `cc.card=${card}`, network);
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      postgres,
      '--label',
      `cc.card=${card}`,
      '--network',
      network,
      '-e',
      'POSTGRES_DB=kestra',
      '-e',
      'POSTGRES_USER=kestra',
      '-e',
      `POSTGRES_PASSWORD=${databasePassword}`,
      postgresImage,
    );
    await waitFor(
      () => {
        docker('exec', postgres, 'pg_isready', '-U', 'kestra', '-d', 'kestra');
        return true;
      },
      'PostgreSQL',
      120,
    );
    execFileSync(process.execPath, ['deployment/kestra/render-config.mjs'], {
      stdio: 'pipe',
      env: {
        ...process.env,
        CC_KESTRA_PROFILE: 'all-docker',
        CC_KESTRA_RUNTIME_DIR: runtime,
        CC_KESTRA_RUNTIME_MOUNT_PATH: runtime,
        CC_KESTRA_AUTH_FILE: join(directory, 'auth.json'),
        CC_KESTRA_DATABASE_PASSWORD_FILE: join(directory, 'database-password'),
        CC_KESTRA_DATABASE_URL: `jdbc:postgresql://${postgres}:5432/kestra`,
        CC_KESTRA_DATABASE_USERNAME: 'kestra',
        CC_KESTRA_URL: 'http://kestra:8080',
        CC_KESTRA_WORKER_BASE_URL: 'http://stub:9000',
        CC_KESTRA_WORKER_DISPATCH_SECRET_FILE: join(
          directory,
          'dispatch-secret',
        ),
      },
    });
    const environment = JSON.parse(
      await readFile(join(runtime, 'runtime-environment.json'), 'utf8'),
    );
    await writeFile(
      join(directory, 'kestra.env'),
      Object.entries(environment)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
      { mode: 0o600 },
    );
    await writeFile(join(stubDirectory, 'requests.jsonl'), '', {
      mode: 0o666,
    });
    await copyFile(
      'deployment/kestra/stub-dispatch.mjs',
      join(stubDirectory, 'stub-dispatch.mjs'),
    );
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      stub,
      '--label',
      `cc.card=${card}`,
      '--network',
      network,
      '--network-alias',
      'stub',
      '-p',
      '127.0.0.1::9000',
      '-v',
      `${stubDirectory}:/stub`,
      '-e',
      'STUB_LOG=/stub/requests.jsonl',
      '-e',
      `STUB_DISPATCH_TOKEN=${dispatchSecret}`,
      nodeImage,
      'node',
      '/stub/stub-dispatch.mjs',
    );
    stubOrigin = `http://127.0.0.1:${Number(docker('port', stub, '9000/tcp').split(':').at(-1))}`;
    await waitFor(async () => {
      const response = await fetch(`${stubOrigin}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    }, 'The dispatch stub');
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      kestra,
      '--label',
      `cc.card=${card}`,
      '--network',
      network,
      '--user',
      `${process.getuid()}:${process.getgid()}`,
      '-p',
      '127.0.0.1::8080',
      '--env-file',
      join(directory, 'kestra.env'),
      '-v',
      `${runtime}:${runtime}:ro`,
      '-v',
      `${storage}:/app/storage`,
      kestraImage,
      'server',
      'standalone',
      '--config',
      join(runtime, 'application.yaml'),
    );
    // Docker gives Kestra a new port at each start.
    const kestraReady = async () => {
      origin = `http://127.0.0.1:${Number(docker('port', kestra, '8080/tcp').split(':').at(-1))}`;
      await waitFor(
        async () => {
          const response = await fetch(
            `${origin}/api/v1/main/flows/search?size=1`,
            {
              headers: { authorization },
              signal: AbortSignal.timeout(2000),
            },
          );
          return response.ok;
        },
        'Kestra',
        360,
        () =>
          docker(
            'ps',
            '-a',
            '--filter',
            `name=${kestra}`,
            '--format',
            '{{.Status}}',
          ) +
          '\n' +
          docker('logs', kestra, '--tail', '120'),
      );
    };
    await kestraReady();
    const live = { authorization, directory, network, names };
    return {
      ...live,
      /** The present address, because a restart changes the port. */
      get origin() {
        return origin;
      },
      stubName: stub,
      kestraName: kestra,
      stop,
      /** Restart Kestra on the same database. `docker restart` keeps a container with `--rm`. */
      async restartKestra() {
        docker('restart', kestra);
        await kestraReady();
      },
      async upload(name) {
        const response = await fetch(`${origin}/api/v1/main/flows`, {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-yaml',
          },
          body: await flowSource(name),
        });
        const uploaded = await response.text();
        assert.equal(response.status, 200, `Upload ${name}: ${uploaded}`);
      },
      /** Upload a flow body that the test changed, to prove what a change reaches. */
      async uploadText(yaml) {
        // The flow exists, so Kestra takes an update as a PUT of its ID (design 6.4 step 2).
        const response = await fetch(
          `${origin}/api/v1/main/flows/campus.application/job_execution_batch`,
          {
            method: 'PUT',
            headers: {
              authorization,
              'content-type': 'application/x-yaml',
            },
            body: yaml,
          },
        );
        assert.equal(response.status, 200, 'Upload the changed flow');
      },
      /** Upload one API-built schedule flow document as application/x-yaml. */
      async uploadSchedule(document) {
        const response = await fetch(`${origin}/api/v1/main/flows`, {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-yaml',
          },
          body: document,
        });
        if (response.status !== 200)
          assert.fail(
            `Upload schedule flow: ${response.status} ${await response.text()}`,
          );
        return await response.json();
      },
      async deleteFlow(flowId) {
        const response = await fetch(
          `${origin}/api/v1/main/flows/campus.application/${flowId}`,
          { method: 'DELETE', headers: { authorization } },
        );
        assert.ok(
          [200, 204, 404].includes(response.status),
          `Delete ${flowId}: ${response.status}`,
        );
      },
      async triggers(flowId) {
        const response = await fetch(
          `${origin}/api/v1/main/triggers/campus.application/${flowId}?size=10`,
          {
            headers: { authorization },
            signal: AbortSignal.timeout(5000),
          },
        );
        assert.equal(response.status, 200, `Triggers of ${flowId}`);
        return (await response.json()).results ?? [];
      },
      async firstTrigger(flowId) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const [trigger] = await this.triggers(flowId);
          if (trigger) return trigger;
          await delay(500);
        }
        assert.fail(`The schedule trigger of ${flowId} did not appear.`);
      },
      async executionsOf(flowId) {
        const response = await fetch(
          `${origin}/api/v1/main/executions?namespace=campus.application&flowId=${encodeURIComponent(flowId)}&size=100`,
          {
            headers: { authorization },
            signal: AbortSignal.timeout(5000),
          },
        );
        assert.equal(response.status, 200, `Executions of ${flowId}`);
        const body = await response.json();
        const items = Array.isArray(body)
          ? body
          : (body.results ?? body.content ?? []);
        return items.filter((item) => item.flowId === flowId);
      },
      /**
       * Backfill one schedule trigger and answer its executions.
       * Under `recoverMissedSchedules: NONE`, Kestra advances the trigger to its next future
       * date when the first backfill execution ends. A window must hold one run (`runs: true`)
       * or no run (`runs: false`). A window with many runs measures only its first run.
       */
      async backfill(flowId, start, end, { runs = true } = {}) {
        const trigger = await this.firstTrigger(flowId);
        const response = await fetch(`${origin}/api/v1/main/triggers`, {
          method: 'PUT',
          headers: {
            authorization,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            ...trigger,
            backfill: { start, end, paused: false },
          }),
        });
        assert.equal(
          response.status,
          200,
          `Backfill ${flowId}: ${await response.text()}`,
        );
        if (!runs) {
          let cleared = false;
          for (let attempt = 0; attempt < 120; attempt += 1) {
            const [current] = await this.triggers(flowId);
            if (current && current.backfill == null) {
              cleared = true;
              break;
            }
            await delay(250);
          }
          assert.ok(cleared, `The empty backfill of ${flowId} did not finish.`);
          await delay(500);
          return await this.triggered(flowId);
        }
        let rows = [];
        for (let attempt = 0; attempt < 120; attempt += 1) {
          rows = await this.triggered(flowId);
          if (
            rows.length >= 1 &&
            rows.every(
              (row) =>
                row.state !== null &&
                row.state !== 'RUNNING' &&
                row.state !== 'CREATED',
            )
          )
            break;
          await delay(250);
        }
        await delay(500);
        return await this.triggered(flowId);
      },
      /** Every execution of one flow with its trigger date, trigger ID, and end state. */
      async triggered(flowId) {
        const list = await this.executionsOf(flowId);
        const details = await Promise.all(
          list.map((item) => this.execution(item.id).catch(() => null)),
        );
        return details
          .filter(Boolean)
          .map((item) => ({
            id: item.id,
            state: item.state?.current ?? null,
            triggerDate: item.trigger?.variables?.date ?? null,
            triggerId: item.trigger?.id ?? item.trigger?.triggerId ?? null,
          }))
          .sort((left, right) =>
            String(left.triggerDate).localeCompare(String(right.triggerDate)),
          );
      },
      async start(flowId, inputs) {
        const form = new FormData();
        for (const [key, value] of Object.entries(inputs))
          form.set(key, String(value));
        const response = await fetch(
          `${origin}/api/v1/main/executions/campus.application/${flowId}`,
          { method: 'POST', headers: { authorization }, body: form },
        );
        assert.equal(response.status, 200, `Start ${flowId}`);
        return (await response.json()).id;
      },
      /** Start a flow and answer the refusal of a missing required input. */
      async startRefused(flowId, inputs) {
        const form = new FormData();
        for (const [key, value] of Object.entries(inputs))
          form.set(key, String(value));
        return fetch(
          `${origin}/api/v1/main/executions/campus.application/${flowId}`,
          { method: 'POST', headers: { authorization }, body: form },
        );
      },
      async execution(executionId) {
        const response = await fetch(
          `${origin}/api/v1/main/executions/${executionId}`,
          { headers: { authorization }, signal: AbortSignal.timeout(5000) },
        );
        return response.json();
      },
      /** Set the scenario of one job before its start (the control route of the stub). */
      async scenario(jobId, scenario) {
        const response = await fetch(`${stubOrigin}/control`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jobId, scenario }),
        });
        assert.equal(response.status, 200, `The scenario of ${jobId}`);
      },
      async records() {
        const text = await readFile(
          join(stubDirectory, 'requests.jsonl'),
          'utf8',
        );
        return text
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((record) => record.path !== '/health');
      },
      async waitForState(executionId, expected) {
        const accepted = [expected].flat();
        let state = '';
        for (let attempt = 0; attempt < 360; attempt += 1) {
          try {
            state = (await this.execution(executionId)).state.current;
          } catch {
            /* Retry while the execution record settles. */
          }
          if (terminal.has(state)) break;
          await delay(500);
        }
        if (!accepted.includes(state)) {
          const detail = await readFile(
            join(stubDirectory, 'requests.jsonl'),
            'utf8',
          );
          assert.fail(
            `Execution ${executionId} ended ${state}.\n${JSON.stringify(
              await this.execution(executionId),
              null,
              2,
            )}\n${detail}\n${docker('logs', stub, '--tail', '40')}`,
          );
        }
        return this.execution(executionId);
      },
      async danglingVolumes() {
        return docker('volume', 'ls', '-q', '-f', 'dangling=true')
          .split('\n')
          .filter(Boolean).length;
      },
      danglingBefore,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

test('the harness starts Kestra with the pinned runtime image and uploads every flow', async () => {
  for (const name of flows) await flowSource(name);
  // The run uses the pinned runtime image of deployment/kestra/runtime.json.
  assert.equal(runtime.version, '1.3.37');
  assert.ok(kestraImage.endsWith(runtime.image.platformDigest));
  fixture = await startFixture();
  for (const name of flows) await fixture.upload(name);
});

test('G11: one manual execution of job_detail_expiry posts one expireJobDetails request with the bearer token', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_detail_expiry', {});
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const dispatches = records.filter(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.step === 'expireJobDetails',
  );
  assert.equal(dispatches.length, 1, JSON.stringify(records));
  const [dispatch] = dispatches;
  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.authorized, true);
  assert.deepEqual(dispatch.body, { step: 'expireJobDetails' });
});

// ---------------------------------------------------------------------------------------------
// Slice 5: the generic job workflow. `job_execution` runs `begin`, `split`, one batch subflow per
// batch, and `finalize`, and the batch subflow runs the steps of the split answer in order.
// ---------------------------------------------------------------------------------------------

/** Every step request of one run, in log order. */
const stepCalls = (records) =>
  records.filter(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.step !== 'expireJobDetails',
  );

/** The keys of one step form of the frame (slice 4 names). */
const STEP_KEYS = {
  begin: [
    'correlationId',
    'customerId',
    'jobId',
    'kestraExecutionId',
    'step',
    'trigger',
  ],
  split: ['correlationId', 'customerId', 'executionId', 'jobId', 'step'],
  step: [
    'attempt',
    'batch',
    'correlationId',
    'customerId',
    'executionId',
    'jobId',
    'step',
  ],
  finalize: [
    'correlationId',
    'customerId',
    'executionId',
    'failed',
    'jobId',
    'step',
  ],
};

/** The form of one recorded call. */
const formOf = (call) =>
  call.body.step === 'begin'
    ? 'begin'
    : call.body.step === 'split'
      ? 'split'
      : call.body.step === 'finalize'
        ? 'finalize'
        : 'step';

/** One job execution of the pattern, waited to its terminal state. */
async function runJob(scenario, expected = 'SUCCESS') {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, { delay: 120, itemsPerBatch: 2, ...scenario });
  const before = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await fixture.waitForState(executionId, expected);
  return {
    jobId,
    correlationId,
    executionId,
    calls: stepCalls((await fixture.records()).slice(before)),
  };
}

test('job_execution runs five batches of two steps in order with the bearer token', async () => {
  const { jobId, correlationId, executionId, calls } = await runJob({
    batches: 5,
    steps: ['updateApiData', 'updateEntityCache'],
  });
  // One begin, one split, two step calls per batch, one finalize.
  assert.equal(
    calls.length,
    13,
    JSON.stringify(calls.map((call) => call.body)),
  );
  assert.deepEqual(calls.map(formOf), [
    'begin',
    'split',
    ...Array.from({ length: 5 }, () => ['step', 'step']).flat(),
    'finalize',
  ]);
  // G1: every request carries the token, and the stub wrote the boolean only.
  for (const call of calls) assert.equal(call.authorized, true, call.path);
  // G2: each body holds exactly the keys of its step form, so no item data and no job config.
  for (const call of calls) {
    const keys = Object.keys(call.body).sort();
    const expected = [...STEP_KEYS[formOf(call)]];
    if (formOf(call) === 'finalize') {
      // The main finalize names no failure flag: the errors task owns that key.
      assert.deepEqual(
        keys,
        expected.filter((key) => key !== 'failed'),
      );
    } else assert.deepEqual(keys, expected);
    assert.equal(call.body.customerId, 'C0123456');
    assert.equal(call.body.jobId, jobId);
    assert.equal(call.body.correlationId, correlationId);
  }
  // G4: the begin answer reaches every later call, and its Kestra ID is the execution itself.
  const [begin] = calls;
  assert.equal(begin.body.kestraExecutionId, executionId);
  // G6: a start of job_execution without the trigger input stays `start`.
  assert.equal(begin.body.trigger, 'start');
  const execution = calls[1].body.executionId;
  assert.match(execution, /^execution-\d{3}$/);
  for (const call of calls.slice(1))
    assert.equal(call.body.executionId, execution, formOf(call));
  // G4: the batch number arrives as a JSON number, and each batch runs once.
  const steps = calls.filter((call) => formOf(call) === 'step');
  assert.equal(steps.length, 10);
  for (const batch of [0, 1, 2, 3, 4]) {
    const ofBatch = steps.filter((call) => call.body.batch === batch);
    // G3: the two steps of one batch run in the order of the split list, one at a time.
    assert.deepEqual(
      ofBatch.map((call) => call.body.step),
      ['updateApiData', 'updateEntityCache'],
      `batch ${batch}`,
    );
    assert.ok(
      ofBatch[0].endedAt <= ofBatch[1].startedAt,
      `batch ${batch} ran its steps together`,
    );
  }
  // G3: finalize starts after the last batch call ends.
  assert.ok(
    calls.at(-1).startedAt >= Math.max(...steps.map((call) => call.endedAt)),
    'finalize started before the last batch call ended',
  );
  assert.equal(calls.at(-1).body.step, 'finalize');
});

test('job_execution runs an empty job through begin, split, and finalize only', async () => {
  const { calls } = await runJob({ batches: 0, steps: ['updateApiData'] });
  assert.deepEqual(
    calls.map(formOf),
    ['begin', 'split', 'finalize'],
    JSON.stringify(calls.map((call) => call.body)),
  );
});

test('job_execution runs the head list before split and the tail list after the batches', async () => {
  const { calls } = await runJob({
    batches: 2,
    steps: ['updateEntityCache'],
    head: ['listFromApi'],
    tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
  });
  // The flow holds no step name: the head and tail lists arrive in the begin and split answers.
  assert.deepEqual(
    calls.map((call) => call.body.step),
    [
      'begin',
      'listFromApi',
      'split',
      'updateEntityCache',
      'updateEntityCache',
      'aggregateDataset',
      'updateEntityCacheAggregate',
      'finalize',
    ],
    JSON.stringify(calls.map((call) => call.body)),
  );
  const head = calls[1];
  const tail = calls.slice(-3, -1);
  // A head or tail body holds the six unbatched keys and no batch number (eng-lead ruling 3).
  for (const call of [head, ...tail]) {
    assert.deepEqual(Object.keys(call.body).sort(), [
      'attempt',
      'correlationId',
      'customerId',
      'executionId',
      'jobId',
      'step',
    ]);
    assert.equal('batch' in call.body, false);
    assert.equal(typeof call.body.attempt, 'number');
    assert.equal(call.authorized, true);
  }
  // The order holds on the clock too: head before split, tail after the last batch, finalize last.
  assert.ok(
    head.endedAt <= calls[2].startedAt,
    'split started before the head list ended',
  );
  const batches = calls.filter(
    (call) => call.body.step === 'updateEntityCache',
  );
  const lastBatchEnd = Math.max(...batches.map((call) => call.endedAt));
  assert.ok(
    tail[0].startedAt >= lastBatchEnd,
    'the tail started before the last batch ended',
  );
  assert.ok(
    tail[0].endedAt <= tail[1].startedAt,
    'the two tail steps ran together',
  );
  assert.ok(
    calls.at(-1).startedAt >= tail[1].endedAt,
    'finalize started before the tail ended',
  );
});

test('job_execution runs a before step before split and both after steps in order', async () => {
  const { calls } = await runJob({
    batches: 2,
    steps: ['updateApiData'],
    before: ['readSource'],
    after: ['aggregateDataset', 'writeSheet'],
  });
  assert.deepEqual(
    calls.map((call) => call.body.step),
    [
      'begin',
      'readSource',
      'split',
      'updateApiData',
      'updateApiData',
      'aggregateDataset',
      'writeSheet',
      'finalize',
    ],
    JSON.stringify(calls.map((call) => call.body)),
  );
  const [begin, readSource, split, ...rest] = calls;
  const finalize = rest.at(-1);
  const afterCalls = rest.slice(-3, -1);
  const data = rest.slice(0, -3);
  // G1: the before step ends before split starts, and each runs as batch 0 of its own step.
  assert.equal(readSource.body.batch, 0);
  assert.ok(
    readSource.startedAt >= begin.endedAt,
    'the before step started before begin',
  );
  assert.ok(
    readSource.endedAt <= split.startedAt,
    'split started before the before step ended',
  );
  // The two batches run at once; each data call carries its own batch number.
  assert.deepEqual(data.map((call) => call.body.batch).sort(), [0, 1]);
  // G1: both after steps start after every batch call ends, run in list order, and finalize
  // starts after the last one.
  for (const call of afterCalls) {
    assert.equal(call.body.batch, 0);
    assert.ok(
      call.startedAt >= Math.max(...data.map((entry) => entry.endedAt)),
      'an after step started before the last batch ended',
    );
  }
  assert.ok(
    afterCalls[0].endedAt <= afterCalls[1].startedAt,
    'the two after steps ran together',
  );
  assert.ok(
    finalize.startedAt >= afterCalls[1].endedAt,
    'finalize started before the last after step ended',
  );
  // Every call carries the same application execution ID.
  for (const call of calls.slice(1))
    assert.equal(call.body.executionId, calls[1].body.executionId);
});

test('a retried step call repeats the failed call and carries its attempt field', async () => {
  const { calls } = await runJob({
    batches: 2,
    steps: ['updateApiData', 'updateEntityCache'],
    fail: { batch: 1, step: 'updateEntityCache', calls: 1, status: 503 },
  });
  const retried = calls.filter(
    (call) =>
      formOf(call) === 'step' &&
      call.body.batch === 1 &&
      call.body.step === 'updateEntityCache',
  );
  assert.equal(retried.length, 2, 'Kestra repeated the one failed call once.');
  assert.equal(retried[0].status, 503);
  assert.equal(retried[1].status, 200);
  // G5, observed on the pinned image: Kestra 1.3.37 clears the task attempt list before the first
  // retry, so `taskrun.attemptsCount` still answers 0 in that call. The next retry answers 1. The
  // worker frame releases the claim of the attempt that failed after it (review R1), so the
  // repeated call of the same attempt recovers the batch and runs it. A live duplicate stays
  // refused as 409 `step-busy` while the owner runs (`worker/src/job-steps-mock-db.test.mjs`).
  for (const call of retried) assert.equal(typeof call.body.attempt, 'number');
  assert.equal(retried[1].body.attempt, retried[0].body.attempt);
});

test('a step call that fails twice after its claim recovers on the third call', async () => {
  const { calls } = await runJob({
    batches: 1,
    steps: ['updateApiData'],
    fail: { batch: 0, step: 'updateApiData', calls: 2, status: 503 },
  });
  const retried = calls.filter(
    (call) => formOf(call) === 'step' && call.body.step === 'updateApiData',
  );
  assert.deepEqual(
    retried.map((call) => call.status),
    [503, 503, 200],
    'the retry policy delivered three calls',
  );
  // The pinned 1.3.37 runtime renders the first retry of a task at attempt 0 (ConcurrencyLimit
  // clears the attempts list) and the next retry at attempt 1. The frame releases 0, and the 040
  // claim lets the higher attempt take over, so both retries recover.
  assert.deepEqual(
    retried.map((call) => call.body.attempt),
    [0, 0, 1],
    'the retry policy delivered the runtime attempt values',
  );
  assert.equal(calls.at(-1).body.step, 'finalize');
});

test('a busy step answers 409 step-busy and the batch repeats it before the next step', async () => {
  const { calls } = await runJob({
    batches: 1,
    steps: ['updateApiData', 'updateEntityCache'],
    fail: { batch: 0, step: 'updateApiData', calls: 1, status: 409 },
  });
  const first = calls.filter(
    (call) => formOf(call) === 'step' && call.body.step === 'updateApiData',
  );
  // Ruling 6: the flow never starts the next step on a busy answer, so it repeats the same step.
  assert.equal(first.length, 2, 'the busy call was repeated once');
  assert.equal(first[0].status, 409);
  assert.deepEqual(first[0].answer, { error: 'step-busy' });
  assert.equal(first[1].status, 200);
  const next = calls.find(
    (call) => formOf(call) === 'step' && call.body.step === 'updateEntityCache',
  );
  assert.ok(next, 'the next step ran');
  assert.ok(
    next.startedAt >= first[1].endedAt,
    'the next step started after the repeated step ended',
  );
});

test('a failing batch ends the job execution FAILED with one finalize of failed true', async () => {
  const { calls } = await runJob(
    {
      batches: 2,
      steps: ['updateApiData'],
      fail: { batch: 0, step: 'updateApiData', calls: 99, status: 503 },
    },
    'FAILED',
  );
  // G6: the errors branch posts one finalize with `failed: true`, and no main finalize runs.
  const finalizes = calls.filter((call) => formOf(call) === 'finalize');
  assert.equal(
    finalizes.length,
    1,
    JSON.stringify(finalizes.map((c) => c.body)),
  );
  assert.equal(finalizes[0].body.failed, true);
  // The one failed batch retried, and every retry of it answered 503 (Kestra re-sends an in-flight
  // call after the flow ends, so the count is a floor, not an exact value).
  const failed = calls.filter(
    (call) =>
      formOf(call) === 'step' && call.body.batch === 0 && call.status === 503,
  );
  assert.ok(
    failed.length >= 3,
    `The step call used ${failed.length} attempts of its three.`,
  );
  // The other batch still ran, and the end branch followed the last call.
  assert.ok(
    calls.some((call) => formOf(call) === 'step' && call.body.batch === 1),
    'the second batch ran',
  );
  assert.ok(
    finalizes[0].startedAt >=
      Math.max(
        ...calls
          .filter((call) => call !== finalizes[0])
          .map((call) => call.endedAt),
      ),
    'the end branch started after the last batch call',
  );
});

test('job_execution starts one follow-up Subflow for one finalize job ID and none for an empty list', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const mainJobId = randomUUID();
  const followUpJobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(mainJobId, {
    delay: 60,
    itemsPerBatch: 1,
    batches: 0,
    steps: ['updateApiData'],
    followUpJobIds: [followUpJobId],
  });
  await fixture.scenario(followUpJobId, {
    delay: 60,
    itemsPerBatch: 1,
    batches: 0,
    steps: ['updateApiData'],
  });
  const before = (await fixture.records()).length;
  const mainExecutionId = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId: mainJobId,
    correlationId,
  });
  await fixture.waitForState(mainExecutionId, 'SUCCESS');
  let records = [];
  for (let attempt = 0; attempt < 120; attempt += 1) {
    records = stepCalls((await fixture.records()).slice(before));
    if (
      records.some(
        (call) =>
          call.body.jobId === followUpJobId && formOf(call) === 'finalize',
      )
    )
      break;
    await delay(250);
  }
  const mainCalls = records.filter((call) => call.body.jobId === mainJobId);
  const followUpCalls = records.filter(
    (call) => call.body.jobId === followUpJobId,
  );
  assert.deepEqual(
    mainCalls.map(formOf),
    ['begin', 'split', 'finalize'],
    JSON.stringify(mainCalls.map((call) => call.body)),
  );
  assert.deepEqual(mainCalls.at(-1).answer.followUpJobIds, [followUpJobId]);
  assert.deepEqual(
    followUpCalls.map(formOf),
    ['begin', 'split', 'finalize'],
    JSON.stringify(followUpCalls.map((call) => call.body)),
  );
  // The follow-up carries the same customer and correlation, and a new Kestra execution.
  for (const call of followUpCalls) {
    assert.equal(call.body.customerId, 'C0123456');
    assert.equal(call.body.correlationId, correlationId);
    assert.equal(call.authorized, true);
  }
  assert.notEqual(
    followUpCalls[0].body.kestraExecutionId,
    mainExecutionId,
    'the follow-up is a new Kestra execution',
  );
  assert.ok(
    followUpCalls[0].startedAt >= mainCalls.at(-1).endedAt,
    'the follow-up started after finalize answered',
  );

  // An empty follow-up list starts no second execution.
  const emptyJobId = randomUUID();
  await fixture.scenario(emptyJobId, {
    delay: 60,
    itemsPerBatch: 1,
    batches: 0,
    steps: ['updateApiData'],
    followUpJobIds: [],
  });
  const emptyBefore = (await fixture.records()).length;
  const emptyExecutionId = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId: emptyJobId,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(emptyExecutionId, 'SUCCESS');
  const emptyCalls = stepCalls((await fixture.records()).slice(emptyBefore));
  assert.ok(emptyCalls.length > 0);
  for (const call of emptyCalls)
    assert.equal(
      call.body.jobId,
      emptyJobId,
      'the empty list started a follow-up',
    );
  assert.deepEqual([...new Set(emptyCalls.map(formOf))].sort(), [
    'begin',
    'finalize',
    'split',
  ]);
});

test('three jobs of four batches hold the pool of three and the per-job limit of two', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const runs = [];
  const before = (await fixture.records()).length;
  for (let index = 0; index < 3; index += 1) {
    const jobId = randomUUID();
    const correlationId = randomUUID();
    await fixture.scenario(jobId, {
      batches: 4,
      steps: ['updateApiData'],
      itemsPerBatch: 2,
      delay: 400,
    });
    runs.push({
      jobId,
      executionId: await fixture.start('job_execution', {
        customerId: 'C0123456',
        jobId,
        correlationId,
      }),
    });
  }
  for (const run of runs)
    await fixture.waitForState(run.executionId, 'SUCCESS');
  // One job alone may still use at most two of the three pool slots.
  const alone = randomUUID();
  await fixture.scenario(alone, {
    batches: 4,
    steps: ['updateApiData'],
    itemsPerBatch: 2,
    delay: 400,
  });
  const aloneExecution = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId: alone,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(aloneExecution, 'SUCCESS');
  const calls = stepCalls((await fixture.records()).slice(before)).filter(
    (call) => formOf(call) === 'step',
  );
  // G7: at no moment do more than three batch calls run, nor more than two of one job.
  const events = calls
    .flatMap((call) => [
      { at: call.startedAt, delta: 1, jobId: call.body.jobId },
      { at: call.endedAt, delta: -1, jobId: call.body.jobId },
    ])
    .sort((left, right) => left.at - right.at || left.delta - right.delta);
  let running = 0;
  const perJob = new Map();
  let most = 0;
  for (const event of events) {
    running += event.delta;
    perJob.set(event.jobId, (perJob.get(event.jobId) ?? 0) + event.delta);
    most = Math.max(most, running);
    assert.ok(
      perJob.get(event.jobId) <= 2,
      `one job ran ${perJob.get(event.jobId)} batch calls together`,
    );
  }
  assert.ok(most <= 3, `${most} batch calls ran together`);
  assert.equal(calls.length, 16, 'each of the sixteen batches ran once');
});

test('a changed pool reaches a running job and a queued execution', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const original = await flowSource('job-execution-batch.yaml');
  const changed = original.replace('  limit: 3', '  limit: 1');
  assert.notEqual(changed, original, 'the batch flow holds the pool limit');
  const together = (calls) => {
    const events = calls
      .flatMap((call) => [
        { at: call.startedAt, delta: 1 },
        { at: call.endedAt, delta: -1 },
      ])
      .sort((left, right) => left.at - right.at || left.delta - right.delta);
    let most = 0;
    let count = 0;
    for (const event of events) {
      count += event.delta;
      most = Math.max(most, count);
    }
    return most;
  };
  const start = (jobId) =>
    fixture.start('job_execution', {
      customerId: 'C0123456',
      jobId,
      correlationId: randomUUID(),
    });
  const job = async (batches, delay) => {
    const jobId = randomUUID();
    await fixture.scenario(jobId, {
      batches,
      steps: ['updateApiData'],
      itemsPerBatch: 2,
      delay,
    });
    return { jobId, executionId: await start(jobId) };
  };
  const callsOf = async (jobId) =>
    stepCalls(await fixture.records()).filter(
      (call) => formOf(call) === 'step' && call.body.jobId === jobId,
    );

  // Phase 1: a job that is running when the flow changes.
  const first = await job(12, 700);
  await new Promise((resolve) => setTimeout(resolve, 900));
  await fixture.uploadText(changed);
  const changedAt = Date.now();
  await fixture.waitForState(first.executionId, 'SUCCESS');
  const firstCalls = await callsOf(first.jobId);
  const runningAfterChange = together(
    firstCalls.filter((call) => call.startedAt >= changedAt),
  );

  // Phase 2: an execution that queued before the flow changed.
  await fixture.uploadText(original);
  const second = await job(6, 700);
  const third = await job(6, 700);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await fixture.uploadText(changed);
  await fixture.waitForState(second.executionId, 'SUCCESS');
  await fixture.waitForState(third.executionId, 'SUCCESS');
  const thirdCalls = await callsOf(third.jobId);

  // Phase 3: a start after the change reads the new number.
  const fourth = await job(3, 500);
  await fixture.waitForState(fourth.executionId, 'SUCCESS');
  const fourthCalls = await callsOf(fourth.jobId);
  // Restore the flow so every later case reads the pool of three.
  await fixture.uploadText(original);
  // The facts of ruling 5, observed on the pinned image: a changed flow limit reaches a job
  // that is already running, an execution that queued before the change, and every later
  // start. Kestra keys the flow concurrency by flow ID, not by the revision of the execution.
  assert.equal(
    runningAfterChange,
    1,
    'a running job reads the changed limit for batches that have not started',
  );
  assert.equal(
    together(thirdCalls),
    1,
    'an execution that queued before the change reads the changed limit',
  );
  assert.equal(
    together(fourthCalls),
    1,
    'a start after the change reads the changed limit',
  );
  assert.equal(firstCalls.length, 12);
  assert.equal(thirdCalls.length, 6);
  assert.equal(fourthCalls.length, 3);
});

test('job_execution_poll runs three rounds and waits the answer of each', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 2,
    waitSeconds: 1,
    itemsPerBatch: 2,
  });
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const steps = records.filter(
    (record) => record.path === '/dispatch/job-step',
  );
  const begin = steps.find((record) => record.body?.step === 'begin');
  const split = steps.find((record) => record.body?.step === 'split');
  const issue = steps.find((record) => record.body?.step === 'issueCommands');
  const polls = steps.filter((record) => record.body?.step === 'pollCommands');
  const finalize = steps.find((record) => record.body?.step === 'finalize');
  assert.ok(begin && split && issue && finalize, JSON.stringify(steps));
  // Card 6b ruling 3: the split answer names the poll step, and the flow holds no step name.
  assert.equal(split.answer.pollStep, 'pollCommands');
  assert.deepEqual(split.answer.steps, ['issueCommands']);
  // The issue subflow holds the application execution ID, not the Kestra one.
  assert.equal(issue.body.executionId, begin.answer.executionId);
  // Ruling 3: one poll round per loop iteration, and the round is `taskrun.iteration`.
  assert.deepEqual(
    polls.map((record) => record.body.round),
    [0, 1, 2],
  );
  // G8: the first Kestra attempt of each round is 0.
  assert.deepEqual(
    polls.map((record) => record.body.attempt),
    [0, 0, 0],
  );
  assert.deepEqual(
    polls.map((record) => record.answer.done),
    [false, false, true],
  );
  // Ruling 4: the Pause took its `waitSeconds` from the worker answer, so the rounds are one
  // second apart. The spike measured the PT1M default of `checkFrequency.interval`; the wait
  // here is the answer's own 1 s.
  for (let index = 1; index < polls.length; index += 1) {
    const wait = polls[index].startedAt - polls[index - 1].endedAt;
    assert.ok(wait >= 900, `The pause waited ${wait} ms, not one second.`);
  }
  assert.equal(finalize.answer.status, 'completed');
  assert.equal(finalize.body.failed, undefined);
});

test('a retried poll task keeps its round, and the round alone separates the rounds', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 1,
    waitSeconds: 1,
    pollFailRound: 0,
    pollFailCalls: 1,
  });
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const polls = records.filter(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.step === 'pollCommands',
  );
  // The failed round repeats with the same `taskrun.iteration`. The lane shows that
  // `taskrun.attemptsCount` stays 0 for the Request retry on 1.3.37, so the attempt component of
  // the claim stays 0 within one round; the round component alone rises, and a released claim is
  // taken back by the recover call.
  assert.deepEqual(
    polls.map((record) => [record.body.round, record.body.attempt]),
    [
      [0, 0],
      [0, 0],
      [1, 0],
    ],
  );
  assert.deepEqual(
    polls.map((record) => record.status),
    [503, 200, 200],
  );
});

test('job_execution_poll of an expired job answers done at once and finalizes with failures', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 0,
    waitSeconds: 1,
    itemsPerBatch: 0,
    failureCount: 2,
  });
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const steps = records.filter(
    (record) => record.path === '/dispatch/job-step',
  );
  const polls = steps.filter((record) => record.body?.step === 'pollCommands');
  // The frame answers done on its first call, so the loop runs one round.
  assert.equal(polls.length, 1);
  assert.equal(polls[0].answer.done, true);
  const finalize = steps.find((record) => record.body?.step === 'finalize');
  assert.equal(finalize.answer.status, 'completed');
  assert.equal(finalize.answer.failureCount, 2);
});

test('a cancel during the polls keeps the loop until the worker answers done', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const base = {
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 100,
    waitSeconds: 1,
  };
  await fixture.scenario(jobId, base);
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId: randomUUID(),
  });
  // Wait until the loop reaches its first wait. A cancel does not kill the flow: the issued
  // commands still need their polls, and the worker alone decides when the loop ends (ruling 8).
  let polls = 0;
  for (let attempt = 0; attempt < 240 && polls === 0; attempt += 1) {
    const records = (await fixture.records()).slice(recordsBefore);
    polls = records.filter(
      (record) =>
        record.path === '/dispatch/job-step' &&
        record.body?.step === 'pollCommands',
    ).length;
    if (polls === 0) await delay(250);
  }
  assert.ok(polls > 0, 'The poll loop started.');
  // The next answer ends the job, as the frame does once every issued item is cancelled.
  await fixture.scenario(jobId, {
    ...base,
    pollRounds: 1,
    failureCount: 1,
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const steps = records.filter(
    (record) => record.path === '/dispatch/job-step',
  );
  const pollRecords = steps.filter(
    (record) => record.body?.step === 'pollCommands',
  );
  // The flow polled again after the cancel and ended on the worker's done answer.
  assert.ok(pollRecords.length >= 2, 'The loop polled after the cancel.');
  assert.equal(pollRecords.at(-1).answer.done, true);
  const finalize = steps.find((record) => record.body?.step === 'finalize');
  assert.equal(finalize.answer.status, 'completed');
  assert.equal(finalize.answer.failureCount, 1);
});

test('a polling job holds no batch slot while a second job runs in a pool of one', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  // Card 6b ruling 2: the poll loop sits outside the install pool. The API writes the
  // "Parallel batches" setting into the batch flow, so the test sets that flow to one.
  const original = await flowSource('job-execution-batch.yaml');
  const one = original.replace(/limit: 3/, 'limit: 1');
  assert.notEqual(one, original);
  await fixture.uploadText(one);
  try {
    const polledJob = randomUUID();
    const batchJob = randomUUID();
    await fixture.scenario(polledJob, {
      batches: 1,
      steps: ['issueCommands'],
      pollStep: 'pollCommands',
      pollRounds: 3,
      waitSeconds: 2,
    });
    await fixture.scenario(batchJob, {
      batches: 1,
      steps: ['updateApiData'],
      delay: 1_000,
    });
    const recordsBefore = (await fixture.records()).length;
    const polledExecution = await fixture.start('job_execution_poll', {
      customerId: 'C0123456',
      jobId: polledJob,
      correlationId: randomUUID(),
    });
    // Wait until the polling job is inside its poll loop, holding no batch slot.
    let polled = false;
    for (let attempt = 0; attempt < 240 && !polled; attempt += 1) {
      const records = (await fixture.records()).slice(recordsBefore);
      polled = records.some(
        (record) =>
          record.path === '/dispatch/job-step' &&
          record.body?.step === 'pollCommands',
      );
      if (!polled) await delay(250);
    }
    assert.ok(polled, 'The polling job reached its first poll.');
    const batchExecution = await fixture.start('job_execution', {
      customerId: 'C0123456',
      jobId: batchJob,
      correlationId: randomUUID(),
    });
    await fixture.waitForState(batchExecution, 'SUCCESS');
    await fixture.waitForState(polledExecution, 'SUCCESS');
    const records = (await fixture.records()).slice(recordsBefore);
    const stepOf = (job) =>
      records.filter(
        (record) =>
          record.path === '/dispatch/job-step' && record.body?.jobId === job,
      );
    const pollRecords = stepOf(polledJob);
    const batchRecords = stepOf(batchJob);
    const firstPoll = pollRecords.find(
      (record) => record.body?.step === 'pollCommands',
    );
    const batchStep = batchRecords.find(
      (record) => record.body?.step === 'updateApiData',
    );
    const polledFinalize = pollRecords.find(
      (record) => record.body?.step === 'finalize',
    );
    assert.ok(batchStep && polledFinalize, JSON.stringify(records));
    // The second job ran while the first waited for its devices, so the poll holds no slot.
    assert.ok(
      batchStep.startedAt < polledFinalize.startedAt,
      'The second job ran after the polling job ended.',
    );
  } finally {
    await fixture.uploadText(original);
  }
});

/** Start one user write job of the stub. Its polls answer `waitSeconds` until `pollRounds`. */
async function startUserWrite(scenario) {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['updateApiData'],
    pollStep: 'verifyApiData',
    itemsPerBatch: 1,
    ...scenario,
  });
  const startedAt = Date.now();
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId: randomUUID(),
  });
  return {
    startedAt,
    executionId,
    /** The step calls of this job, in log order. */
    calls: async () =>
      stepCalls(await fixture.records()).filter(
        (call) => call.body.jobId === jobId,
      ),
  };
}
/** Each poll of the read-back waited for the answer of the poll before it. A 503 names no wait. */
function assertWaits(calls, waitSeconds) {
  const polls = calls.filter((call) => call.body.step === 'verifyApiData');
  for (const [index, poll] of polls.slice(1).entries())
    assert.ok(
      polls[index].status !== 200 ||
        poll.startedAt - polls[index].endedAt >= waitSeconds * 1000,
      `poll ${index + 1} left before its wait ended`,
    );
}

test('S4-W5: a Suspend behind eight single edits leaves in less than 3 seconds', async (t) => {
  const original = await flowSource('job-execution-batch.yaml');
  // The default of the "Parallel batches" setting.
  const four = original.replace('  limit: 3', '  limit: 4');
  assert.notEqual(four, original);
  await fixture.uploadText(four);
  try {
    const jobs = [];
    const start = async () =>
      jobs.push(await startUserWrite({ pollRounds: 1, waitSeconds: 40 }));
    // Eight people each save one user. Then an administrator suspends one account.
    for (let index = 0; index < 8; index += 1) await start();
    // Kestra keeps no order for jobs that start together. After this pause, each edit waits for its
    // read-back, or it would hold a place of the pool or stand in its queue.
    await delay(5_000);
    await start();
    for (const job of jobs)
      await fixture.waitForState(job.executionId, 'SUCCESS');
    const suspend = jobs.at(-1);
    const sent = (await suspend.calls()).find(
      (call) => call.body.step === 'updateApiData',
    );
    const milliseconds = sent.startedAt - suspend.startedAt;
    t.diagnostic(`The Suspend left after ${milliseconds} ms.`);
    assert.ok(
      milliseconds < 3_000,
      `The Suspend left after ${milliseconds} ms`,
    );
    for (const job of jobs) assertWaits(await job.calls(), 40);
  } finally {
    await fixture.uploadText(original);
  }
});

test('S4-W5: a poll answer without a wait starts the next round', async () => {
  // A call that stops after 10 minutes answers this, because its other batches are due.
  const job = await startUserWrite({ pollRounds: 2, waitSeconds: 0 });
  await fixture.waitForState(job.executionId, 'SUCCESS');
  assert.deepEqual(
    (await job.calls())
      .filter(({ body }) => body.step === 'verifyApiData')
      .map(({ body }) => body.round),
    [0, 1, 2],
  );
});

test('S4-W5: a Kestra restart during the wait repeats no batch step, and the job ends', async () => {
  const job = await startUserWrite({
    batches: 2,
    pollRounds: 2,
    waitSeconds: 15,
  });
  await waitFor(
    async () => (await job.calls()).at(-1)?.body.step === 'verifyApiData',
    'The first poll',
  );
  await fixture.restartKestra();
  await fixture.waitForState(job.executionId, 'SUCCESS');
  const calls = await job.calls();
  assertWaits(calls, 15);
  // The two batches run together, so their order is free.
  const names = calls.map(({ body }) =>
    [body.step, body.batch ?? body.round].join(' ').trim(),
  );
  assert.deepEqual(names.slice(2, 4).sort(), [
    'updateApiData 0',
    'updateApiData 1',
  ]);
  assert.deepEqual(
    [...names.slice(0, 2), ...names.slice(4)],
    [
      'begin',
      'split',
      'verifyApiData 0',
      'verifyApiData 1',
      'verifyApiData 2',
      'finalize',
    ],
  );
});

/**
 * One user write job of four batches that ends on the errors branch. One `finalize` with
 * `failed: true` comes after each other call. Answers the calls and the polls of that branch.
 */
async function runFailedUserWrite(scenario) {
  const job = await startUserWrite({
    batches: 4,
    pollRounds: 2,
    waitSeconds: 2,
    ...scenario,
  });
  await fixture.waitForState(job.executionId, 'FAILED');
  const calls = await job.calls();
  const finalizes = calls.filter(({ body }) => body.step === 'finalize');
  assert.deepEqual(
    finalizes.map(({ body }) => body.failed),
    [true],
  );
  assert.ok(
    calls.every(
      (call) => call === finalizes[0] || call.endedAt <= finalizes[0].startedAt,
    ),
    'a call ran beside or after finalize',
  );
  const polls = calls.filter(
    ({ body }) => body.step !== 'finalize' && body.failed === true,
  );
  for (const { body, authorized } of polls) {
    assert.equal(authorized, true);
    assert.equal(body.step, 'verifyApiData');
    assert.deepEqual(
      Object.keys(body).sort(),
      [...STEP_KEYS.finalize, 'attempt', 'round'].sort(),
    );
  }
  assertWaits(polls, 2);
  return { calls, polls };
}
const lostBatch = {
  fail: { batch: 2, step: 'updateApiData', calls: 99, status: 503 },
};
/** The calls of one request that always gets 503. Its task has three attempts, and the HTTP client
 *  of Kestra sends each attempt two times. */
const lostCalls = 6;

test('user-write-outcomes: a job with one lost batch of four polls before its finalize', async () => {
  const { calls, polls } = await runFailedUserWrite(lostBatch);
  assert.deepEqual(
    calls.filter(({ body }) => body.batch === 2).map(({ status }) => status),
    Array(lostCalls).fill(503),
  );
  assert.deepEqual(
    polls.map(({ body, status }) => [body.round, body.attempt, status]),
    [
      [0, 0, 200],
      [1, 0, 200],
      [2, 0, 200],
    ],
  );
});

test('user-write-outcomes: a poll of the errors branch that fails in each attempt still gets its finalize', async () => {
  const { polls } = await runFailedUserWrite({
    ...lostBatch,
    pollFailRound: 1,
    pollFailCalls: 99,
  });
  assert.deepEqual(
    polls.map(({ body, status }) => [body.round, status]),
    [[0, 200], ...Array(lostCalls).fill([1, 503])],
  );
});

test('user-write-outcomes: a job with a failed split gets no poll and still gets its finalize', async () => {
  const { calls, polls } = await runFailedUserWrite({ splitStatus: 503 });
  assert.deepEqual(polls, []);
  assert.deepEqual(
    calls.map(({ body }) => body.step),
    ['begin', ...Array(lostCalls).fill('split'), 'finalize'],
  );
});

test('user-write-outcomes: a failed poll of the main loop starts the polls of the errors branch', async () => {
  // The main loop takes each failure, so round 1 of the errors branch gets its answer.
  const { calls, polls } = await runFailedUserWrite({
    pollFailRound: 1,
    pollFailCalls: lostCalls,
  });
  assert.deepEqual(
    calls
      .filter(({ body }) => body.step === 'verifyApiData' && !body.failed)
      .map(({ body, status }) => [body.round, status]),
    [[0, 200], ...Array(lostCalls).fill([1, 503])],
  );
  assert.deepEqual(
    polls.map(({ body, status }) => [body.round, status]),
    [
      [0, 200],
      [1, 200],
      [2, 200],
    ],
  );
});

/** One API-built schedule flow with its own schedule and job identity. */
function scheduleFixture(overrides = {}) {
  const scheduleId = overrides.scheduleId ?? randomUUID();
  const jobId = overrides.jobId ?? randomUUID();
  const input = {
    customerId: 'C0123456',
    jobId,
    correlationId: randomUUID(),
    operationId: randomUUID(),
    workflow: overrides.workflow ?? 'job_execution',
    schedule: {
      scheduleId,
      frequency: overrides.frequency ?? 'daily',
      weekdays: overrides.weekdays ?? null,
      weekInterval: overrides.weekInterval ?? null,
      monthEdge: overrides.monthEdge ?? null,
      monthWeekday: overrides.monthWeekday ?? null,
      monthWeekdayPosition: overrides.monthWeekdayPosition ?? null,
      runTime: overrides.runTime ?? '09:30',
      timeZone: overrides.timeZone ?? 'America/New_York',
      startDate: overrides.startDate ?? '2026-11-01',
      endDate: overrides.endDate ?? null,
    },
  };
  return {
    scheduleId,
    jobId,
    flowId: scheduleFlowId(scheduleId),
    document: scheduleFlowDocument(input),
  };
}

const datesOf = (rows) => rows.map((row) => row.triggerDate);

/** Backfill one single-run window of one fresh schedule flow and check its trigger dates. */
async function measureScheduleWindow(overrides, start, end, expected, label) {
  const flow = scheduleFixture(overrides);
  await fixture.scenario(flow.jobId, {
    delay: 0,
    claim: { run: false, reason: 'overlap' },
  });
  await fixture.uploadSchedule(flow.document);
  const rows = await fixture.backfill(flow.flowId, start, end, {
    runs: expected.length > 0,
  });
  if (expected.length > 0)
    assert.ok(
      rows.every((row) => row.state === 'SUCCESS'),
      `${label}: ${JSON.stringify(rows)}`,
    );
  process.stdout.write(
    `${JSON.stringify({
      scheduleMeasurement: label,
      measured: datesOf(rows),
      expected,
    })}\n`,
  );
  assert.deepEqual(datesOf(rows), expected, label);
}

test('the Kestra lane measures the daylight-saving trigger dates of daily rules', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const dailyNewYork = (runTime) => ({
    frequency: 'daily',
    runTime,
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  });
  const cases = [
    [
      '02:30',
      '2026-03-07',
      '2026-03-07T00:00:00-05:00',
      '2026-03-08T00:00:00-05:00',
      ['2026-03-07T02:30:00-05:00'],
    ],
    [
      '02:30',
      '2026-03-08 spring forward',
      '2026-03-08T00:00:00-05:00',
      '2026-03-09T00:00:00-04:00',
      [],
    ],
    [
      '02:30',
      '2026-03-09',
      '2026-03-09T00:00:00-04:00',
      '2026-03-10T00:00:00-04:00',
      ['2026-03-09T02:30:00-04:00'],
    ],
    [
      '01:30',
      '2026-03-07',
      '2026-03-07T00:00:00-05:00',
      '2026-03-08T00:00:00-05:00',
      ['2026-03-07T01:30:00-05:00'],
    ],
    [
      '01:30',
      '2026-03-08 spring forward',
      '2026-03-08T00:00:00-05:00',
      '2026-03-09T00:00:00-04:00',
      ['2026-03-08T01:30:00-05:00'],
    ],
    [
      '01:30',
      '2026-03-09',
      '2026-03-09T00:00:00-04:00',
      '2026-03-10T00:00:00-04:00',
      ['2026-03-09T01:30:00-04:00'],
    ],
    [
      '02:30',
      '2026-10-31',
      '2026-10-31T00:00:00-04:00',
      '2026-11-01T00:00:00-04:00',
      ['2026-10-31T02:30:00-04:00'],
    ],
    [
      '02:30',
      '2026-11-01 fall back',
      '2026-11-01T00:00:00-04:00',
      '2026-11-02T00:00:00-05:00',
      ['2026-11-01T02:30:00-05:00'],
    ],
    [
      '02:30',
      '2026-11-02',
      '2026-11-02T00:00:00-05:00',
      '2026-11-03T00:00:00-05:00',
      ['2026-11-02T02:30:00-05:00'],
    ],
    [
      '01:30',
      '2026-10-31',
      '2026-10-31T00:00:00-04:00',
      '2026-11-01T00:00:00-04:00',
      ['2026-10-31T01:30:00-04:00'],
    ],
    [
      '01:30',
      '2026-11-01 fall back',
      '2026-11-01T00:00:00-04:00',
      '2026-11-02T00:00:00-05:00',
      ['2026-11-01T01:30:00-04:00'],
    ],
    [
      '01:30',
      '2026-11-02',
      '2026-11-02T00:00:00-05:00',
      '2026-11-03T00:00:00-05:00',
      ['2026-11-02T01:30:00-05:00'],
    ],
  ];
  for (const [runTime, day, start, end, expected] of cases)
    await measureScheduleWindow(
      dailyNewYork(runTime),
      start,
      end,
      expected,
      `daily ${runTime} America/New_York ${day}`,
    );
});

test('the Kestra lane measures every schedule rule at 23:30 and 00:30 with Expression conditions', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const everyOtherFridayNewYork = {
    frequency: 'weekly',
    weekdays: [5],
    weekInterval: 2,
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-11-06',
  };
  const everyOtherFridayAuckland = {
    ...everyOtherFridayNewYork,
    runTime: '00:30',
    timeZone: 'Pacific/Auckland',
  };
  await measureScheduleWindow(
    everyOtherFridayNewYork,
    '2026-11-06T00:00:00-05:00',
    '2026-11-07T00:00:00-05:00',
    ['2026-11-06T23:30:00-05:00'],
    'every other Friday 23:30 America/New_York first Friday',
  );
  await measureScheduleWindow(
    everyOtherFridayNewYork,
    '2026-11-13T00:00:00-05:00',
    '2026-11-14T00:00:00-05:00',
    [],
    'every other Friday 23:30 America/New_York middle Friday skips',
  );
  await measureScheduleWindow(
    everyOtherFridayNewYork,
    '2026-11-20T00:00:00-05:00',
    '2026-11-21T00:00:00-05:00',
    ['2026-11-20T23:30:00-05:00'],
    'every other Friday 23:30 America/New_York second Friday',
  );
  await measureScheduleWindow(
    everyOtherFridayAuckland,
    '2026-11-06T00:00:00+13:00',
    '2026-11-07T00:00:00+13:00',
    ['2026-11-06T00:30:00+13:00'],
    'every other Friday 00:30 Pacific/Auckland first Friday',
  );
  await measureScheduleWindow(
    everyOtherFridayAuckland,
    '2026-11-13T00:00:00+13:00',
    '2026-11-14T00:00:00+13:00',
    [],
    'every other Friday 00:30 Pacific/Auckland middle Friday skips',
  );
  await measureScheduleWindow(
    everyOtherFridayAuckland,
    '2026-11-20T00:00:00+13:00',
    '2026-11-21T00:00:00+13:00',
    ['2026-11-20T00:30:00+13:00'],
    'every other Friday 00:30 Pacific/Auckland second Friday',
  );

  const lastDayNewYork = {
    frequency: 'monthly-day',
    monthEdge: 'last',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  };
  const lastDayAuckland = {
    ...lastDayNewYork,
    runTime: '00:30',
    timeZone: 'Pacific/Auckland',
  };
  await measureScheduleWindow(
    lastDayNewYork,
    '2026-11-30T00:00:00-05:00',
    '2026-12-01T00:00:00-05:00',
    ['2026-11-30T23:30:00-05:00'],
    'last day of month 23:30 America/New_York',
  );
  await measureScheduleWindow(
    lastDayNewYork,
    '2026-11-29T00:00:00-05:00',
    '2026-11-30T00:00:00-05:00',
    [],
    'day before month end 23:30 America/New_York skips',
  );
  await measureScheduleWindow(
    lastDayAuckland,
    '2026-11-30T00:00:00+13:00',
    '2026-12-01T00:00:00+13:00',
    ['2026-11-30T00:30:00+13:00'],
    'last day of month 00:30 Pacific/Auckland',
  );
  await measureScheduleWindow(
    lastDayAuckland,
    '2026-11-29T00:00:00+13:00',
    '2026-11-30T00:00:00+13:00',
    [],
    'day before month end 00:30 Pacific/Auckland skips',
  );

  const secondWednesdayNewYork = {
    frequency: 'monthly-weekday',
    monthWeekday: 3,
    monthWeekdayPosition: '2',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  };
  const secondWednesdayAuckland = {
    ...secondWednesdayNewYork,
    runTime: '00:30',
    timeZone: 'Pacific/Auckland',
  };
  await measureScheduleWindow(
    secondWednesdayNewYork,
    '2026-11-11T00:00:00-05:00',
    '2026-11-12T00:00:00-05:00',
    ['2026-11-11T23:30:00-05:00'],
    'second Wednesday 23:30 America/New_York',
  );
  await measureScheduleWindow(
    secondWednesdayNewYork,
    '2026-11-04T00:00:00-05:00',
    '2026-11-05T00:00:00-05:00',
    [],
    'first Wednesday 23:30 America/New_York skips',
  );
  await measureScheduleWindow(
    secondWednesdayNewYork,
    '2026-11-18T00:00:00-05:00',
    '2026-11-19T00:00:00-05:00',
    [],
    'third Wednesday 23:30 America/New_York skips',
  );
  await measureScheduleWindow(
    secondWednesdayAuckland,
    '2026-11-11T00:00:00+13:00',
    '2026-11-12T00:00:00+13:00',
    ['2026-11-11T00:30:00+13:00'],
    'second Wednesday 00:30 Pacific/Auckland',
  );
  await measureScheduleWindow(
    secondWednesdayAuckland,
    '2026-11-04T00:00:00+13:00',
    '2026-11-05T00:00:00+13:00',
    [],
    'first Wednesday 00:30 Pacific/Auckland skips',
  );
  await measureScheduleWindow(
    secondWednesdayAuckland,
    '2026-11-18T00:00:00+13:00',
    '2026-11-19T00:00:00+13:00',
    [],
    'third Wednesday 00:30 Pacific/Auckland skips',
  );

  const fifthSundayNewYork = {
    frequency: 'monthly-weekday',
    monthWeekday: 7,
    monthWeekdayPosition: '5',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  };
  await measureScheduleWindow(
    fifthSundayNewYork,
    '2026-05-28T00:00:00-04:00',
    '2026-06-01T00:00:00-04:00',
    ['2026-05-31T23:30:00-04:00'],
    'fifth Sunday present 23:30 America/New_York',
  );
  await measureScheduleWindow(
    fifthSundayNewYork,
    '2026-10-28T00:00:00-04:00',
    '2026-11-01T00:00:00-04:00',
    [],
    'fifth Sunday absent 23:30 America/New_York',
  );
  await measureScheduleWindow(
    { ...fifthSundayNewYork, runTime: '00:30', timeZone: 'Pacific/Auckland' },
    '2026-05-31T00:00:00+12:00',
    '2026-06-01T00:00:00+12:00',
    ['2026-05-31T00:30:00+12:00'],
    'fifth Sunday present 00:30 Pacific/Auckland',
  );
  await measureScheduleWindow(
    { ...fifthSundayNewYork, runTime: '00:30', timeZone: 'Pacific/Auckland' },
    '2026-10-28T00:00:00+13:00',
    '2026-11-01T00:00:00+13:00',
    [],
    'fifth Sunday absent 00:30 Pacific/Auckland',
  );
});

test('the Kestra lane measures monthly rules across a daylight-saving change', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const lastDayBerlin = {
    frequency: 'monthly-day',
    monthEdge: 'last',
    runTime: '00:30',
    timeZone: 'Europe/Berlin',
    startDate: '2021-01-01',
  };
  await measureScheduleWindow(
    lastDayBerlin,
    '2021-10-30T00:00:00+02:00',
    '2021-10-31T00:00:00+02:00',
    [],
    'last day 00:30 Europe/Berlin day before month end skips',
  );
  await measureScheduleWindow(
    lastDayBerlin,
    '2021-10-31T00:00:00+02:00',
    '2021-11-01T00:00:00+01:00',
    ['2021-10-31T00:30:00+02:00'],
    'last day 00:30 Europe/Berlin across fall back',
  );
  const lastWednesdayBerlin = {
    frequency: 'monthly-weekday',
    monthWeekday: 3,
    monthWeekdayPosition: 'last',
    runTime: '23:30',
    timeZone: 'Europe/Berlin',
    startDate: '2021-01-01',
  };
  await measureScheduleWindow(
    lastWednesdayBerlin,
    '2021-03-24T00:00:00+01:00',
    '2021-03-25T00:00:00+01:00',
    [],
    'last Wednesday 23:30 Europe/Berlin fourth Wednesday skips',
  );
  await measureScheduleWindow(
    lastWednesdayBerlin,
    '2021-03-31T00:00:00+02:00',
    '2021-04-01T00:00:00+02:00',
    ['2021-03-31T23:30:00+02:00'],
    'last Wednesday 23:30 Europe/Berlin across spring forward',
  );
});

test('the Kestra flow GET source equals the uploaded schedule document', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const flow = scheduleFixture();
  await fixture.uploadSchedule(flow.document);
  const response = await fetch(
    `${fixture.origin}/api/v1/main/flows/campus.application/${flow.flowId}?source=true`,
    {
      headers: { authorization: fixture.authorization },
      signal: AbortSignal.timeout(5000),
    },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.source, flow.document);
});

test('the Kestra lane starts no run for a passed run time, a pause, or a resume', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const now = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const localMinutes = Number(parts.hour) * 60 + Number(parts.minute) - 10;
  const runMinutes = (localMinutes + 1440) % 1440;
  const runTime = `${String(Math.floor(runMinutes / 60)).padStart(2, '0')}:${String(runMinutes % 60).padStart(2, '0')}`;
  const startDate = `${parts.year}-${parts.month}-${parts.day}`;
  const flow = scheduleFixture({
    frequency: 'daily',
    runTime,
    timeZone: 'America/New_York',
    startDate,
  });
  await fixture.scenario(flow.jobId, {
    delay: 0,
    claim: { run: false, reason: 'overlap' },
  });
  await fixture.uploadSchedule(flow.document);
  await delay(4000);
  assert.deepEqual(
    await fixture.triggered(flow.flowId),
    [],
    'A passed run time starts no run.',
  );
  await fixture.deleteFlow(flow.flowId);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if ((await fixture.triggers(flow.flowId)).length === 0) break;
    await delay(500);
  }
  assert.deepEqual(await fixture.triggers(flow.flowId), []);
  assert.deepEqual(await fixture.triggered(flow.flowId), []);
  await fixture.uploadSchedule(flow.document);
  await delay(4000);
  assert.deepEqual(
    await fixture.triggered(flow.flowId),
    [],
    'A resume after a passed run time starts no run.',
  );
});

test('the Kestra lane skips the Subflow on an overlap claim', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const flow = scheduleFixture({
    frequency: 'daily',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  });
  await fixture.scenario(flow.jobId, {
    delay: 0,
    claim: { run: false, reason: 'overlap' },
  });
  const recordsBefore = (await fixture.records()).length;
  await fixture.uploadSchedule(flow.document);
  const rows = await fixture.backfill(
    flow.flowId,
    '2026-11-05T00:00:00-05:00',
    '2026-11-07T00:00:00-05:00',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const calls = records.filter(
    (record) =>
      record.path === '/dispatch/job-step' && record.body?.jobId === flow.jobId,
  );
  assert.equal(
    calls.some((record) => record.body?.step === 'scheduleClaim'),
    true,
  );
  assert.equal(
    calls.some((record) => record.body?.step === 'begin'),
    false,
    'The if skipped the job_execution Subflow.',
  );
});

test('the Kestra lane passes trigger schedule from a scheduled run to begin', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const flow = scheduleFixture({
    frequency: 'daily',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  });
  await fixture.scenario(flow.jobId, {
    delay: 0,
    claim: { run: true },
    batches: 0,
    steps: [],
    head: [],
    before: [],
    tail: [],
    after: [],
  });
  const recordsBefore = (await fixture.records()).length;
  await fixture.uploadSchedule(flow.document);
  const rows = await fixture.backfill(
    flow.flowId,
    '2026-11-09T00:00:00-05:00',
    '2026-11-11T00:00:00-05:00',
  );
  assert.equal(rows.length, 1);
  await fixture.waitForState(rows[0].id, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const claim = records.find(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.jobId === flow.jobId &&
      record.body?.step === 'scheduleClaim',
  );
  assert.ok(claim, 'The schedule trigger called the claim gate.');
  assert.equal(claim.body.customerId, 'C0123456');
  assert.equal(claim.body.scheduleId, flow.scheduleId);
  assert.equal(claim.body.kestraExecutionId, rows[0].id);
  assert.equal(
    claim.body.dueAt.startsWith(rows[0].triggerDate),
    true,
    `${claim.body.dueAt} starts with ${rows[0].triggerDate}`,
  );
  const begin = records.find(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.jobId === flow.jobId &&
      record.body?.step === 'begin',
  );
  assert.ok(begin, 'The Subflow started job_execution.');
  assert.equal(begin.body.trigger, 'schedule');
});

test('the Kestra lane passes trigger schedule to begin through job_execution_poll', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const flow = scheduleFixture({
    workflow: 'job_execution_poll',
    frequency: 'daily',
    runTime: '23:30',
    timeZone: 'America/New_York',
    startDate: '2026-01-01',
  });
  await fixture.scenario(flow.jobId, {
    delay: 0,
    claim: { run: true },
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 0,
    waitSeconds: 1,
    itemsPerBatch: 1,
  });
  const recordsBefore = (await fixture.records()).length;
  await fixture.uploadSchedule(flow.document);
  const rows = await fixture.backfill(
    flow.flowId,
    '2026-11-09T00:00:00-05:00',
    '2026-11-11T00:00:00-05:00',
  );
  assert.equal(rows.length, 1);
  await fixture.waitForState(rows[0].id, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const calls = records.filter(
    (record) =>
      record.path === '/dispatch/job-step' && record.body?.jobId === flow.jobId,
  );
  const begin = calls.find((record) => record.body?.step === 'begin');
  assert.ok(begin, 'The Subflow started job_execution_poll.');
  assert.equal(begin.body.trigger, 'schedule');
  assert.equal(
    calls.some((record) => record.body?.step === 'pollCommands'),
    true,
    'The schedule flow ran the poll workflow, not job_execution.',
  );
});

// ---------------------------------------------------------------------------------------------
// Jobs: a job whose Kestra execution has ended never stays running (R41 (c)). The check reads
// live Kestra executions and the search child filter, and starts job_finalize only after the
// flow ended. The database is a double whose rows hold a created_at 40 days back, so the 404 and
// age path sees an old row.
// ---------------------------------------------------------------------------------------------

function orchestrationFor(live) {
  const authFile = join(live.directory, 'auth.json');
  return new OrchestrationService({
    deployment: {
      services: {
        kestra: {
          endpoint: { url: live.origin, tls: { mode: 'disabled' } },
          authSecretRef: { provider: 'file', path: authFile },
        },
      },
    },
    secret: (reference) => readFileSync(reference.path),
  });
}

/**
 * One JobService whose claim double answers one open execution row. `created_at` is 40 days back,
 * so the row is old. Each claim drains the queue; `queue()` makes the row due again.
 */
function endCheckProbe(live, { jobId, correlationId, kestraExecutionId }) {
  const createdAt = Date.now() - 40 * 24 * 60 * 60 * 1000;
  const row = {
    customerId: 'C0123456',
    jobId,
    correlationId,
    executionId: randomUUID(),
    kestraExecutionId,
    tries: 0,
    old: createdAt < Date.now() - 10 * 60 * 1000,
    open: true,
  };
  let pending = [{ ...row }];
  const logged = [];
  const starts = [];
  const real = orchestrationFor(live);
  const orchestration = {
    jobFlowEnded: (id, old) => real.jobFlowEnded(id, old),
    startJobFinalize: async (ids) => {
      starts.push(ids);
      return real.startJobFinalize(ids);
    },
  };
  const database = {
    connection: {
      query: async (text, values = []) => {
        if (text.includes('claim_open_executions')) {
          const answer = pending.map((entry) => ({ ...entry }));
          pending = [];
          return { rows: [{ result: answer }] };
        }
        if (text.includes('record_end_try')) {
          if (row.open && row.tries === Number(values[1])) {
            row.tries += 1;
            return { rows: [{ result: true }] };
          }
          return { rows: [{ result: false }] };
        }
        throw new Error(`Unexpected probe query: ${text}`);
      },
    },
  };
  const service = new JobService({
    database,
    cache: {
      publish: async () => 1,
      increment: async () => 1,
    },
    orchestration,
    logger: { log: (message) => logged.push(message) },
  });
  return {
    service,
    row,
    logged,
    starts,
    queue: () => {
      pending = [{ ...row }];
    },
  };
}

async function failedFinalizeCalls(jobId, applicationExecutionId) {
  return (await fixture.records()).filter(
    (record) =>
      record.path === '/dispatch/job-step' &&
      record.body?.step === 'finalize' &&
      record.body?.failed === true &&
      record.body?.jobId === jobId &&
      record.body?.executionId === applicationExecutionId,
  );
}

test('stuck-jobs: a poll job in its pause gets no try and no start', async (t) => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['issueCommands'],
    pollStep: 'pollCommands',
    pollRounds: 1,
    waitSeconds: 5,
    itemsPerBatch: 2,
  });
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await waitFor(async () => {
    const records = (await fixture.records()).slice(recordsBefore);
    return records.some(
      (record) =>
        record.path === '/dispatch/job-step' &&
        record.body?.step === 'pollCommands' &&
        record.body?.round === 0,
    );
  }, 'The poll round of the paused job');
  const stateWord = (await fixture.execution(executionId)).state.current;
  t.diagnostic(`stuck-jobs poll pause state word: ${stateWord}`);
  const beforeFinalize = (await fixture.executionsOf('job_finalize')).length;
  const probe = endCheckProbe(fixture, {
    jobId,
    correlationId,
    kestraExecutionId: executionId,
  });
  assert.equal(await probe.service.finishEndedJobs(), true);
  assert.equal(probe.row.tries, 0, 'the paused poll job takes no try');
  assert.deepEqual(probe.starts, []);
  assert.deepEqual(probe.logged, []);
  await delay(1000);
  assert.equal(
    (await failedFinalizeCalls(jobId, probe.row.executionId)).length,
    0,
    'no job_finalize request was posted for the paused poll job',
  );
  assert.equal(
    (await fixture.executionsOf('job_finalize')).length,
    beforeFinalize,
    'no job_finalize execution started while the poll job paused',
  );
  await fixture.waitForState(executionId, 'SUCCESS');
});

test('stuck-jobs: an errors branch in its poll wait gets no try and no start', async (t) => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 1,
    steps: ['updateApiData'],
    pollStep: 'verifyApiData',
    pollRounds: 2,
    waitSeconds: 4,
    itemsPerBatch: 1,
    fail: { batch: 0, step: 'updateApiData', calls: 99, status: 503 },
  });
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_execution_poll', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await waitFor(async () => {
    const records = (await fixture.records()).slice(recordsBefore);
    return records.some(
      (record) =>
        record.path === '/dispatch/job-step' &&
        record.body?.step === 'verifyApiData' &&
        record.body?.failed === true &&
        record.body?.round === 0,
    );
  }, 'The first failed poll of the errors branch');
  const stateWord = (await fixture.execution(executionId)).state.current;
  t.diagnostic(`stuck-jobs errors branch state word: ${stateWord}`);
  const beforeFinalize = (await fixture.executionsOf('job_finalize')).length;
  const probe = endCheckProbe(fixture, {
    jobId,
    correlationId,
    kestraExecutionId: executionId,
  });
  assert.equal(await probe.service.finishEndedJobs(), true);
  assert.equal(
    probe.row.tries,
    0,
    'the errors branch takes no try during its wait',
  );
  assert.deepEqual(probe.starts, []);
  assert.deepEqual(probe.logged, []);
  await delay(1000);
  assert.equal(
    (await failedFinalizeCalls(jobId, probe.row.executionId)).length,
    0,
    'no job_finalize request was posted for the errors branch',
  );
  assert.equal(
    (await fixture.executionsOf('job_finalize')).length,
    beforeFinalize,
    'no job_finalize execution started during the errors branch',
  );
  await fixture.waitForState(executionId, 'FAILED');
});

test('stuck-jobs: a failed parent with a living batch flow gets no try', async (t) => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 2,
    steps: ['updateApiData'],
    itemsPerBatch: 1,
    delay: 50,
    delays: { '1:updateApiData': 20_000 },
    fail: { batch: 0, step: 'updateApiData', calls: 99, status: 503 },
  });
  const executionId = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await fixture.waitForState(executionId, 'FAILED');
  const parent = await fixture.execution(executionId);
  const living = await fetch(
    `${fixture.origin}/api/v1/main/executions/search?triggerExecutionId=${executionId}&state=RUNNING&size=10`,
    {
      headers: { authorization: fixture.authorization },
      signal: AbortSignal.timeout(5000),
    },
  ).then((answer) => answer.json());
  t.diagnostic(
    `stuck-jobs failed parent state word: ${parent.state.current}; living batch search total: ${living.total}`,
  );
  assert.ok(
    living.total >= 1,
    `a living batch flow outlives the failed parent: ${JSON.stringify(living)}`,
  );
  const beforeFinalize = (await fixture.executionsOf('job_finalize')).length;
  const probe = endCheckProbe(fixture, {
    jobId,
    correlationId,
    kestraExecutionId: executionId,
  });
  assert.equal(await probe.service.finishEndedJobs(), true);
  assert.equal(
    probe.row.tries,
    0,
    'the failed parent with a living batch flow takes no try',
  );
  assert.deepEqual(probe.starts, []);
  await delay(1000);
  assert.equal(
    (await fixture.executionsOf('job_finalize')).length,
    beforeFinalize,
    'no job_finalize execution started while the batch flow lives',
  );
  // Let the batch flow end, then repeat the check until the one start occurs.
  for (
    let attempt = 0;
    attempt < 120 && probe.starts.length === 0;
    attempt += 1
  ) {
    await delay(500);
    probe.queue();
    await probe.service.finishEndedJobs();
  }
  assert.equal(probe.starts.length, 1, 'one start after the batch flow ended');
  await delay(1000);
  assert.equal(probe.starts.length, 1, 'a second check starts nothing more');
  await waitFor(
    async () =>
      (await failedFinalizeCalls(jobId, probe.row.executionId)).length === 1,
    'The one failed finalize request of the ended batch job',
    60,
  );
  assert.equal(
    (await failedFinalizeCalls(jobId, probe.row.executionId)).length,
    1,
  );
});

test('stuck-jobs: a job with 100 batches is read and starts one finalize after it ends', async (t) => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, {
    batches: 100,
    steps: ['updateApiData'],
    itemsPerBatch: 1,
    delay: 0,
  });
  const executionId = await fixture.start('job_execution', {
    customerId: 'C0123456',
    jobId,
    correlationId,
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const response = await fetch(
    `${fixture.origin}/api/v1/main/executions/${executionId}`,
    {
      headers: { authorization: fixture.authorization },
      signal: AbortSignal.timeout(10000),
    },
  );
  const text = await response.text();
  const bytes = Buffer.byteLength(text);
  t.diagnostic(`stuck-jobs response size of a 100-batch job: ${bytes} bytes`);
  assert.ok(
    bytes > 65536,
    `a job with 100 batches exceeds the 64 KB default (${bytes} bytes)`,
  );
  const probe = endCheckProbe(fixture, {
    jobId,
    correlationId,
    kestraExecutionId: executionId,
  });
  assert.equal(await probe.service.finishEndedJobs(), true);
  assert.equal(probe.starts.length, 1, 'the ended job starts one finalize');
  await waitFor(
    async () =>
      (await failedFinalizeCalls(jobId, probe.row.executionId)).length === 1,
    'The failed finalize request of the 100-batch job',
    60,
  );
  const runs = await fixture.executionsOf('job_finalize');
  const matching = [];
  for (const run of runs) {
    const detail = await fixture.execution(run.id);
    if (detail.inputs?.jobId === jobId) matching.push(detail);
  }
  assert.equal(
    matching.length,
    1,
    'Kestra holds one job_finalize execution for this job',
  );
});

test('stuck-jobs: a 503 finalize makes one task attempt and two HTTP deliveries', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const correlationId = randomUUID();
  await fixture.scenario(jobId, { finalizeStatus: 503, delay: 0 });
  const before = (await fixture.executionsOf('job_finalize')).length;
  const executionId = await fixture.start('job_finalize', {
    customerId: 'C0123456',
    jobId,
    correlationId,
    executionId: randomUUID(),
  });
  await fixture.waitForState(executionId, 'FAILED');
  const callsOf = async () =>
    (await fixture.records()).filter(
      (record) =>
        record.path === '/dispatch/job-step' &&
        record.body?.step === 'finalize' &&
        record.body?.jobId === jobId,
    );
  await waitFor(
    async () => (await callsOf()).length >= 2,
    'The second HTTP delivery of the one finalize task attempt',
    30,
  );
  const calls = await callsOf();
  assert.equal(calls.length, 2, 'one task attempt sends two HTTP deliveries');
  assert.deepEqual(
    calls.map((call) => call.status),
    [503, 503],
  );
  assert.ok(
    calls[1].startedAt - calls[0].startedAt >= 500,
    'Kestra HTTP client repeats the 503 request about a second later',
  );
  const detail = await fixture.execution(executionId);
  assert.equal(detail.state.current, 'FAILED');
  const taskRuns = (detail.taskRunList ?? []).filter(
    (run) => run.taskId === 'finalizeFailed',
  );
  assert.equal(taskRuns.length, 1, 'one task run');
  assert.equal(
    (taskRuns[0].attempts ?? []).length,
    1,
    'one task attempt with no task retry',
  );
  assert.equal(
    (await fixture.executionsOf('job_finalize')).length,
    before + 1,
    'one flow start',
  );
});
