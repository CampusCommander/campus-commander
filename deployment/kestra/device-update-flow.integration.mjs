import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { kestraImage, postgresImage } from '../profiles/all-docker/render.mjs';

/**
 * Runs the device update flows on the pinned Kestra version against a stub
 * dispatch endpoint. The design section 8.3 P1 test. The run against the real
 * worker belongs to card P2.
 */
const flows = [
  'device-update-reconcile.yaml',
  'job-batch.yaml',
  'device-command-poll.yaml',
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
    docker('network', 'create', network);
    docker(
      'run',
      '-d',
      '--name',
      postgres,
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
      '--name',
      stub,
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
      '--name',
      kestra,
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
    const live = { origin, authorization, directory, network, names };
    return {
      ...live,
      stubName: stub,
      stop,
      async upload(name) {
        const response = await fetch(`${origin}/api/v1/main/flows`, {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-yaml',
          },
          body: await flowSource(name),
        });
        assert.equal(response.status, 200, `Upload ${name}`);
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

test('Kestra runs job_batch with the seven inputs and no item data', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const correlationId = randomUUID();
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('job_batch', {
    customerId: 'C0123456',
    jobId,
    kind: 'device-update',
    batch: 4,
    attemptId,
    inputArtifactId: 'batch-input-4',
    correlationId,
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const dispatches = records.filter(
    (record) => record.path === '/dispatch/job-batch',
  );
  assert.equal(dispatches.length, 1, 'One execution posts one batch request.');
  const [dispatch] = dispatches;
  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.body.executionId, executionId);
  assert.equal(dispatch.body.customerId, 'C0123456');
  assert.equal(dispatch.body.jobId, jobId);
  assert.equal(dispatch.body.kind, 'device-update');
  // The INT input reaches the worker as a JSON number.
  assert.equal(dispatch.body.batch, 4);
  assert.equal(dispatch.body.attemptId, attemptId);
  assert.equal(dispatch.body.inputArtifactId, 'batch-input-4');
  assert.equal(dispatch.body.correlationId, correlationId);
  // The flow carries identities and file references only (rule J8).
  assert.deepEqual(Object.keys(dispatch.body).sort(), [
    'attemptId',
    'batch',
    'correlationId',
    'customerId',
    'executionId',
    'inputArtifactId',
    'jobId',
    'kind',
  ]);
  process.stdout.write(
    `${JSON.stringify({
      scenario: 'job_batch',
      executionId,
      dispatchRequests: dispatches.length,
    })}\n`,
  );
});

test('Kestra runs device_command_poll with a batch and no item data', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const leaseId = randomUUID();
  const correlationId = randomUUID();
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('device_command_poll', {
    customerId: 'C0123456',
    jobId,
    leaseId,
    correlationId,
    batch: 6,
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  const records = (await fixture.records()).slice(recordsBefore);
  const dispatches = records.filter(
    (record) => record.path === '/dispatch/device-command-poll',
  );
  assert.equal(dispatches.length, 1, 'One execution posts one poll request.');
  const [dispatch] = dispatches;
  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.body.executionId, executionId);
  assert.equal(dispatch.body.customerId, 'C0123456');
  assert.equal(dispatch.body.jobId, jobId);
  assert.equal(dispatch.body.leaseId, leaseId);
  assert.equal(dispatch.body.correlationId, correlationId);
  // The INT input reaches the worker as a JSON number.
  assert.equal(dispatch.body.batch, 6);
  // The flow carries identities only (rule J8).
  assert.deepEqual(Object.keys(dispatch.body).sort(), [
    'batch',
    'correlationId',
    'customerId',
    'executionId',
    'jobId',
    'leaseId',
  ]);
  process.stdout.write(
    `${JSON.stringify({
      scenario: 'device_command_poll',
      executionId,
      dispatchRequests: dispatches.length,
    })}\n`,
  );
});

test('a poll start without a batch is refused at the flow input', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const recordsBefore = (await fixture.records()).length;
  const response = await fixture.startRefused('device_command_poll', {
    customerId: 'C0123456',
    jobId: randomUUID(),
    leaseId: randomUUID(),
    correlationId: randomUUID(),
  });
  const detail = await response.text();
  assert.ok(
    response.status >= 400 && response.status < 500,
    `A poll start without a batch answers a refusal.\n${response.status} ${detail}`,
  );
  assert.equal(
    (await fixture.records()).slice(recordsBefore).length,
    0,
    'A refused start sends no dispatch request.',
  );
});

test('the reconcile flow posts one request with its inputs', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const jobId = randomUUID();
  const verifyAttempt = randomUUID();
  const recordsBefore = (await fixture.records()).length;
  const executionId = await fixture.start('device_update_reconcile', {
    customerId: 'C0123456',
    jobId,
    operationNumber: '3',
    verifyAttempt,
    batch: 0,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(executionId, 'SUCCESS');
  let records = (await fixture.records()).slice(recordsBefore);
  let reconciles = records.filter(
    (record) => record.path === '/dispatch/device-update-reconcile',
  );
  assert.equal(reconciles.length, 1);
  assert.equal(reconciles[0].body.operationNumber, '3');
  assert.equal(reconciles[0].body.verifyAttempt, verifyAttempt);
  assert.equal(reconciles[0].body.jobId, jobId);
  // The INT input reaches the worker as a JSON number.
  assert.equal(reconciles[0].body.batch, 0);

  // The batch body carries the batch and the verify attempt, and no other input.
  const batchJobId = randomUUID();
  const batchAttempt = randomUUID();
  const batchBefore = (await fixture.records()).length;
  const batchExecution = await fixture.start('device_update_reconcile', {
    customerId: 'C0123456',
    jobId: batchJobId,
    operationNumber: 'all',
    verifyAttempt: batchAttempt,
    batch: 3,
    correlationId: randomUUID(),
  });
  await fixture.waitForState(batchExecution, 'SUCCESS');
  records = (await fixture.records()).slice(batchBefore);
  reconciles = records.filter(
    (record) => record.path === '/dispatch/device-update-reconcile',
  );
  assert.equal(reconciles.length, 1);
  assert.equal(reconciles[0].body.operationNumber, 'all');
  assert.equal(reconciles[0].body.batch, 3);
  assert.equal(reconciles[0].body.verifyAttempt, batchAttempt);
  assert.equal(reconciles[0].body.jobId, batchJobId);
  process.stdout.write(
    `${JSON.stringify({
      scenario: 'device_update_reconcile',
      executionId,
      batchExecution,
      reconcileRequests: 2,
    })}\n`,
  );
});

test('a reconcile start without its batch or its verify attempt is refused', async () => {
  assert.ok(fixture, 'The Kestra fixture did not start.');
  const complete = {
    customerId: 'C0123456',
    jobId: randomUUID(),
    operationNumber: '3',
    verifyAttempt: randomUUID(),
    batch: 0,
    correlationId: randomUUID(),
  };
  for (const field of ['batch', 'verifyAttempt']) {
    const inputs = { ...complete };
    delete inputs[field];
    const recordsBefore = (await fixture.records()).length;
    const response = await fixture.startRefused(
      'device_update_reconcile',
      inputs,
    );
    const detail = await response.text();
    assert.ok(
      response.status >= 400 && response.status < 500,
      `A reconcile start without ${field} answers a refusal.\n${response.status} ${detail}`,
    );
    assert.equal(
      (await fixture.records()).slice(recordsBefore).length,
      0,
      `A refused start without ${field} sends no dispatch request.`,
    );
  }
});
