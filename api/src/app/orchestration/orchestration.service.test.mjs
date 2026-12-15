import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';

/**
 * The API runtime reads its flows from `deployment/kestra` under the process
 * working directory. This suite builds the final image layout from the
 * checked-in COPY instructions and exercises the packaged flow starters against
 * it (review R1-F1).
 */
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const identity = {
  customerId: 'C0123456',
  jobId: '11111111-1111-4111-8111-111111111111',
  dispatchToken: '22222222-2222-4222-8222-222222222222',
  correlationId: '33333333-3333-4333-8333-333333333333',
};
const layouts = [];
let bundleDirectory;
let serviceBundle;

async function packagedLayout() {
  const dockerfile = await readFile(
    join(repo, 'deployment/images/api.Dockerfile'),
    'utf8',
  );
  // The final image is the last build stage.
  const stage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  const layout = await mkdtemp(join(tmpdir(), 'cc-api-package-'));
  layouts.push(layout);
  let copied = 0;
  for (const line of stage.split('\n')) {
    if (!line.startsWith('COPY ')) continue;
    const tokens = line
      .split(/\s+/)
      .slice(1)
      .filter((token) => !token.startsWith('--'));
    const destination = tokens.pop();
    assert.ok(destination, `The Dockerfile COPY has a destination: ${line}`);
    for (const source of tokens) {
      if (!source.startsWith('/workspace/deployment/')) continue;
      const relative = source.slice('/workspace/'.length);
      const target = destination.endsWith('/')
        ? join(destination, basename(relative))
        : destination;
      await mkdir(dirname(join(layout, target)), { recursive: true });
      await cp(join(repo, relative), join(layout, target), {
        recursive: true,
      });
      copied += 1;
    }
  }
  assert.ok(copied > 0, 'The final stage copies deployment files.');
  return layout;
}

/** Records every request and answers like Kestra does. */
async function kestraStub({ flows = new Map() } = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const entry = {
        method: request.method,
        url: request.url,
        contentType: request.headers['content-type'],
        body,
      };
      requests.push(entry);
      const flowPath = '/api/v1/main/flows/campus.application/';
      if (request.method === 'GET' && request.url?.startsWith(flowPath)) {
        const id = decodeURIComponent(
          request.url.split('?')[0].slice(flowPath.length),
        );
        if (flows.has(id)) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              id,
              namespace: 'campus.application',
              revision: 1,
              source: flows.get(id),
            }),
          );
        } else {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end('{}');
        }
        return;
      }
      if (request.method === 'DELETE' && request.url?.startsWith(flowPath)) {
        if (request.url.includes('delete-fail')) {
          response.writeHead(500);
          response.end();
          return;
        }
        const id = decodeURIComponent(request.url.slice(flowPath.length));
        if (flows.delete(id)) {
          response.writeHead(204);
          response.end();
        } else {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end('{}');
        }
        return;
      }
      if (request.method === 'GET' || request.method === 'DELETE') {
        if (request.url?.includes('delete-fail')) {
          response.writeHead(500);
          response.end();
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      if (request.url === '/api/v1/main/flows') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      if (request.url?.startsWith('/api/v1/main/executions/')) {
        entry.executionId = `execution-${requests.length}`;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id: entry.executionId }));
        return;
      }
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((done) => server.close(done)),
  };
}

async function starter(stub) {
  const module = await import(serviceBundle);
  return new module.OrchestrationService({
    deployment: {
      services: {
        kestra: {
          endpoint: { url: stub.url, tls: { mode: 'disabled' } },
        },
      },
    },
    secret: () =>
      Buffer.from(JSON.stringify({ username: 'api', password: 'secret' })),
  });
}

/** Read one multipart form field from the recorded request body. */
function field(body, name) {
  const match = body.match(new RegExp(`name="${name}"\r\n\r\n([^\r\n]*)`));
  assert.ok(match, `The request carries the ${name} field.`);
  return match[1];
}

function executionRequests(requests) {
  return requests.filter((request) =>
    request.url?.startsWith('/api/v1/main/executions/'),
  );
}

before(async () => {
  bundleDirectory = join(
    repo,
    'node_modules/.cache',
    `cc-orchestration-test-${process.pid}-${randomUUID()}`,
  );
  await mkdir(bundleDirectory, { recursive: true });
  serviceBundle = join(bundleDirectory, 'orchestration.service.mjs');
  await esbuild.build({
    entryPoints: [
      join(repo, 'api/src/app/orchestration/orchestration.service.ts'),
    ],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: serviceBundle,
    packages: 'external',
    tsconfigRaw: {
      compilerOptions: { experimentalDecorators: true, target: 'es2022' },
    },
    logLevel: 'silent',
  });
});

after(async () => {
  for (const layout of layouts)
    await rm(layout, { recursive: true, force: true });
  await rm(bundleDirectory, { recursive: true, force: true });
});

/** Read one packaged file, and fail at an assertion when it is absent. */
async function packaged(layout, relative) {
  try {
    return await readFile(join(layout, relative), 'utf8');
  } catch (error) {
    assert.fail(`The API image does not package ${relative}: ${error.message}`);
  }
}

/** Read each flow file that the service passes to deployFlow. */
async function deployedFlows() {
  const source = await readFile(
    join(repo, 'api/src/app/orchestration/orchestration.service.ts'),
    'utf8',
  );
  return [...source.matchAll(/deployFlow\(\s*'([^']+\.ya?ml)'/g)].map(
    (match) => match[1],
  );
}

test('the API image packages the job and update flows', async () => {
  const layout = await packagedLayout();
  // The parser must see the kestra COPY line, so a missing match fails here.
  await packaged(layout, 'deployment/kestra/job-execution.yaml');
  await packaged(layout, 'deployment/kestra/job-batch.yaml');
  await packaged(layout, 'deployment/kestra/device-update-reconcile.yaml');
  await packaged(layout, 'deployment/kestra/user-schema-change.yaml');
});

test('the API image copies every flow that the service deploys', async () => {
  const flows = await deployedFlows();
  // The service holds one single-line and one multi-line deployFlow call.
  assert.ok(
    flows.includes('device-import.yaml') &&
      flows.includes('device-update-reconcile.yaml'),
    `The flow reader found both call shapes: ${flows.join(', ')}`,
  );
  const layout = await packagedLayout();
  for (const flow of flows) await packaged(layout, `deployment/kestra/${flow}`);
});

test('startDeviceUpdateReconcile deploys and starts the packaged reconcile flow', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const verifyAttempt = randomUUID();
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startDeviceUpdateReconcile({
        customerId: identity.customerId,
        jobId: identity.jobId,
        operationNumber: 3,
        batch: 0,
        verifyAttempt,
        correlationId: identity.correlationId,
      });
    } catch (error) {
      assert.fail(`startDeviceUpdateReconcile failed: ${error.message}`);
    }
    const flow = stub.requests.find(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.ok(flow, 'The starter deployed the flow.');
    assert.match(flow.body, /^id: device_update_reconcile$/m);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/device_update_reconcile',
    );
    assert.equal(field(execution.body, 'customerId'), identity.customerId);
    assert.equal(field(execution.body, 'jobId'), identity.jobId);
    assert.equal(field(execution.body, 'operationNumber'), '3');
    assert.equal(field(execution.body, 'batch'), '0');
    assert.equal(field(execution.body, 'verifyAttempt'), verifyAttempt);
    assert.equal(
      field(execution.body, 'correlationId'),
      identity.correlationId,
    );
    assert.equal(executionId, execution.executionId);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startDeviceUpdateReconcile carries the fan-out batch for an `all` reconcile', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const verifyAttempt = randomUUID();
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startDeviceUpdateReconcile({
        customerId: identity.customerId,
        jobId: identity.jobId,
        operationNumber: 'all',
        batch: 4,
        verifyAttempt,
        correlationId: identity.correlationId,
      });
    } catch (error) {
      assert.fail(`startDeviceUpdateReconcile failed: ${error.message}`);
    }
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(field(execution.body, 'operationNumber'), 'all');
    assert.equal(field(execution.body, 'batch'), '4');
    assert.equal(field(execution.body, 'verifyAttempt'), verifyAttempt);
    assert.equal(executionId, execution.executionId);
    // The packaged flow declares the required INT input and sends it in the body.
    const flow = await packaged(
      layout,
      'deployment/kestra/device-update-reconcile.yaml',
    );
    assert.match(flow, /\n {2}- id: batch\n {4}type: INT\n/);
    assert.doesNotMatch(flow, /required: false/);
    assert.match(flow, /"batch": inputs\.batch/);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startDeviceUpdateReconcile refuses a batch or an attempt that is missing', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const base = {
      customerId: identity.customerId,
      jobId: identity.jobId,
      operationNumber: 'all',
      batch: 0,
      verifyAttempt: randomUUID(),
      correlationId: identity.correlationId,
    };
    for (const input of [
      { ...base, verifyAttempt: undefined },
      { ...base, batch: undefined },
    ]) {
      await assert.rejects(
        () => orchestration.startDeviceUpdateReconcile(input),
        (error) => error?.name === 'ZodError',
      );
    }
    // The refusal comes before the flow start.
    assert.equal(executionRequests(stub.requests).length, 0);
  } finally {
    await stub.close();
  }
});

test('startJobBatch deploys and starts the packaged job_batch flow', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const attemptId = randomUUID();
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startJobBatch({
        customerId: identity.customerId,
        jobId: identity.jobId,
        kind: 'device-update',
        batch: 3,
        attemptId,
        inputArtifactId: 'batch-input-3',
        correlationId: identity.correlationId,
      });
    } catch (error) {
      assert.fail(`startJobBatch failed: ${error.message}`);
    }
    const flow = stub.requests.find(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.ok(flow, 'The starter deployed the flow.');
    assert.match(flow.body, /^id: job_batch$/m);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/job_batch',
    );
    assert.equal(
      execution.contentType?.startsWith('multipart/form-data'),
      true,
    );
    assert.equal(field(execution.body, 'customerId'), identity.customerId);
    assert.equal(field(execution.body, 'jobId'), identity.jobId);
    assert.equal(field(execution.body, 'kind'), 'device-update');
    assert.equal(field(execution.body, 'batch'), '3');
    assert.equal(field(execution.body, 'attemptId'), attemptId);
    assert.equal(field(execution.body, 'inputArtifactId'), 'batch-input-3');
    assert.equal(
      field(execution.body, 'correlationId'),
      identity.correlationId,
    );
    assert.equal(executionId, execution.executionId);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startUserSchemaChange deploys and starts the packaged user_schema_change flow', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startUserSchemaChange(identity);
    } catch (error) {
      assert.fail(`startUserSchemaChange failed: ${error.message}`);
    }
    const flow = stub.requests.find(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.ok(flow, 'The starter deployed the flow.');
    assert.match(flow.body, /^id: user_schema_change$/m);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/user_schema_change',
    );
    assert.equal(
      execution.contentType?.startsWith('multipart/form-data'),
      true,
    );
    assert.equal(field(execution.body, 'customerId'), identity.customerId);
    assert.equal(field(execution.body, 'jobId'), identity.jobId);
    assert.equal(
      field(execution.body, 'dispatchToken'),
      identity.dispatchToken,
    );
    assert.equal(
      field(execution.body, 'correlationId'),
      identity.correlationId,
    );
    assert.equal(executionId, execution.executionId);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startJobExecution deploys both job flows and starts the packaged job_execution flow', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startJobExecution({
        customerId: identity.customerId,
        jobId: identity.jobId,
        correlationId: identity.correlationId,
        batchConcurrency: 7,
        workflow: 'job_execution',
      });
    } catch (error) {
      assert.fail(`startJobExecution failed: ${error.message}`);
    }
    const flows = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    // The batch flow deploys first, so the job flow always finds its subflow.
    assert.equal(flows.length, 2, 'The starter deployed two flows.');
    assert.match(flows[0].body, /^id: job_execution_batch$/m);
    assert.match(flows[1].body, /^id: job_execution$/m);
    // Kestra 1.3.37 accepts a fixed integer only, so the effective setting is written in.
    assert.match(flows[0].body, /^concurrency:\n {2}limit: 7$/m);
    assert.match(flows[1].body, /^ {4}concurrencyLimit: 7$/m);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/job_execution',
    );
    assert.equal(
      execution.contentType?.startsWith('multipart/form-data'),
      true,
    );
    // The flow receives the three identities only: no step list and no job data (design 6.4).
    assert.deepEqual(
      [...execution.body.matchAll(/name="([^"]+)"/g)].map((match) => match[1]),
      ['customerId', 'jobId', 'correlationId'],
    );
    assert.equal(field(execution.body, 'customerId'), identity.customerId);
    assert.equal(field(execution.body, 'jobId'), identity.jobId);
    assert.equal(
      field(execution.body, 'correlationId'),
      identity.correlationId,
    );
    assert.equal(executionId, execution.executionId);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startJobExecution of a poll type deploys the poll flow after the batch flow', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    let executionId;
    try {
      executionId = await orchestration.startJobExecution({
        customerId: identity.customerId,
        jobId: identity.jobId,
        correlationId: identity.correlationId,
        batchConcurrency: 5,
        workflow: 'job_execution_poll',
      });
    } catch (error) {
      assert.fail(`startJobExecution failed: ${error.message}`);
    }
    const flows = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    // The batch flow deploys first, so the poll flow always finds its subflow.
    assert.equal(flows.length, 2, 'The starter deployed two flows.');
    assert.match(flows[0].body, /^id: job_execution_batch$/m);
    assert.match(flows[1].body, /^id: job_execution_poll$/m);
    assert.match(flows[0].body, /^concurrency:\n {2}limit: 5$/m);
    assert.match(flows[1].body, /^ {4}concurrencyLimit: 5$/m);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'The starter started an execution.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/job_execution_poll',
    );
    assert.deepEqual(
      [...execution.body.matchAll(/name="([^"]+)"/g)].map((match) => match[1]),
      ['customerId', 'jobId', 'correlationId'],
    );
    assert.equal(executionId, execution.executionId);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('startJobExecution refuses a workflow outside the allowlist before it deploys', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    for (const workflow of ['job_execution_batch', 'job_execution_other', '']) {
      await assert.rejects(
        orchestration.startJobExecution({
          customerId: identity.customerId,
          jobId: identity.jobId,
          correlationId: identity.correlationId,
          batchConcurrency: 4,
          workflow,
        }),
        (error) => {
          assert.equal(error.name, 'ZodError', workflow);
          return true;
        },
      );
    }
    assert.deepEqual(stub.requests, [], 'A refused start sends no request.');
  } finally {
    await stub.close();
  }
});

test('startJobExecution refuses an out-of-range parallel-batch setting before it deploys', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    for (const batchConcurrency of [0, 65, 1.5]) {
      await assert.rejects(
        orchestration.startJobExecution({
          customerId: identity.customerId,
          jobId: identity.jobId,
          correlationId: identity.correlationId,
          batchConcurrency,
          workflow: 'job_execution',
        }),
        (error) => {
          assert.equal(error.name, 'ZodError', String(batchConcurrency));
          return true;
        },
      );
    }
    assert.deepEqual(stub.requests, [], 'A refused start sends no request.');
  } finally {
    await stub.close();
  }
});

test('withJobConcurrency refuses a flow that holds no concurrency field', async () => {
  const module = await import(serviceBundle);
  assert.throws(
    () => module.withJobConcurrency('id: job_execution\n', 4),
    /no batch concurrency field/,
  );
  assert.equal(
    module.withJobConcurrency(
      'concurrency:\n  limit: 3\n  behavior: QUEUE\n',
      9,
    ),
    'concurrency:\n  limit: 9\n  behavior: QUEUE\n',
  );
  assert.equal(
    module.withJobConcurrency('    concurrencyLimit: 2\n', 9),
    '    concurrencyLimit: 9\n',
  );
});

test('putScheduleFlow posts one YAML document and refuses an invalid flow ID', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const document = JSON.stringify({
      id: 'schedule-11111111-1111-4111-8111-111111111111',
      namespace: 'campus.application',
    });
    const id = 'schedule-11111111-1111-4111-8111-111111111111';
    assert.equal(await orchestration.putScheduleFlow(id, document), id);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].method, 'POST');
    assert.equal(stub.requests[0].url, '/api/v1/main/flows');
    assert.equal(stub.requests[0].contentType, 'application/x-yaml');
    assert.equal(stub.requests[0].body, document);

    await assert.rejects(() => orchestration.putScheduleFlow('Bad', document));
    await assert.rejects(() => orchestration.putScheduleFlow(id, ''));
    assert.equal(stub.requests.length, 1, 'A refused upload sends no request.');
  } finally {
    await stub.close();
  }
});

test('deleteScheduleFlow deletes the flow and counts a 404 as deleted', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const id = 'schedule-11111111-1111-4111-8111-111111111111';
    await orchestration.deleteScheduleFlow(id);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].method, 'DELETE');
    assert.equal(
      stub.requests[0].url,
      `/api/v1/main/flows/campus.application/${id}`,
    );
    await assert.rejects(() => orchestration.deleteScheduleFlow('Bad'));
    await assert.rejects(() =>
      orchestration.deleteScheduleFlow('schedule-delete-fail'),
    );
  } finally {
    await stub.close();
  }
});

test('deleteScheduleFlowIfUnchanged deletes only the exact uploaded source', async () => {
  const id = 'schedule-11111111-1111-4111-8111-111111111111';
  const document = JSON.stringify({
    id,
    namespace: 'campus.application',
    tasks: [{ id: 'first' }],
  });
  const flows = new Map([[id, document]]);
  const stub = await kestraStub({ flows });
  try {
    const orchestration = await starter(stub);
    await orchestration.deleteScheduleFlowIfUnchanged(id, document);
    assert.equal(stub.requests.length, 2);
    assert.equal(stub.requests[0].method, 'GET');
    assert.equal(
      stub.requests[0].url,
      `/api/v1/main/flows/campus.application/${id}?source=true`,
    );
    assert.equal(stub.requests[1].method, 'DELETE');
    assert.equal(flows.has(id), false);

    const replacement = JSON.stringify({
      id,
      namespace: 'campus.application',
      tasks: [{ id: 'replacement' }],
    });
    flows.set(id, replacement);
    const before = stub.requests.length;
    await orchestration.deleteScheduleFlowIfUnchanged(id, document);
    assert.equal(stub.requests.length, before + 1);
    assert.equal(stub.requests.at(-1).method, 'GET');
    assert.equal(flows.get(id), replacement);

    await orchestration.deleteScheduleFlowIfUnchanged(
      'schedule-22222222-2222-4222-8222-222222222222',
      document,
    );
    assert.equal(stub.requests.at(-1).method, 'GET');
    await assert.rejects(() =>
      orchestration.deleteScheduleFlowIfUnchanged('Bad', document),
    );
    await assert.rejects(() =>
      orchestration.deleteScheduleFlowIfUnchanged(id, ''),
    );
  } finally {
    await stub.close();
  }
});

test('deployJobFlows uploads the batch and job flows with the given setting', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    await orchestration.deployJobFlows(6);
    const flows = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.equal(flows.length, 2);
    assert.match(flows[0].body, /^id: job_execution_batch$/m);
    assert.match(flows[1].body, /^id: job_execution$/m);
    assert.match(flows[0].body, /^concurrency:\n {2}limit: 6$/m);
    assert.match(flows[1].body, /^ {4}concurrencyLimit: 6$/m);
    const before = stub.requests.length;
    await assert.rejects(() => orchestration.deployJobFlows(0));
    await assert.rejects(() => orchestration.deployJobFlows(65));
    assert.equal(stub.requests.length, before);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});
