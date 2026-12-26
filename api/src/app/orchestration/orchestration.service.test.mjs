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
let jobServiceBundle;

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

/** A Kestra stub whose answer for each request is the given function. */
async function scriptedKestra(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const entry = {
        method: request.method,
        url: request.url,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      handler(entry, response, request);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.();
        server.close(done);
      }),
  };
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
  jobServiceBundle = join(bundleDirectory, 'job-service.mjs');
  await esbuild.build({
    entryPoints: [join(repo, 'api/src/app/jobs/job-service.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: jobServiceBundle,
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

test('the API image packages the job execution, poll, and expiry flows', async () => {
  const layout = await packagedLayout();
  // The parser must see the kestra COPY line, so a missing match fails here.
  await packaged(layout, 'deployment/kestra/job-execution.yaml');
  await packaged(layout, 'deployment/kestra/job-execution-batch.yaml');
  await packaged(layout, 'deployment/kestra/job-execution-poll.yaml');
  await packaged(layout, 'deployment/kestra/job-detail-expiry.yaml');
  await packaged(layout, 'deployment/kestra/job-finalize.yaml');
});

test('the API image copies every flow that the service deploys', async () => {
  const flows = await deployedFlows();
  // The service holds one single-line and one multi-line deployFlow call.
  assert.ok(
    flows.includes('job-execution-batch.yaml') &&
      flows.includes('job-execution.yaml'),
    `The flow reader found both call shapes: ${flows.join(', ')}`,
  );
  assert.deepEqual([...new Set(flows)].sort(), [
    'job-detail-expiry.yaml',
    'job-execution-batch.yaml',
    'job-execution-poll.yaml',
    'job-execution.yaml',
    'job-finalize.yaml',
    'phase2-connection.yaml',
  ]);
  const layout = await packagedLayout();
  for (const flow of flows) await packaged(layout, `deployment/kestra/${flow}`);
});

test('the category flow start is removed; category jobs use startJobExecution', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    assert.equal(
      ['startUser', 'SchemaChange'].join('') in orchestration,
      false,
      'The category job starts through JobStart and the generic job_execution flow.',
    );
    assert.equal(typeof orchestration.startJobExecution, 'function');
  } finally {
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
  assert.equal(
    module.withJobConcurrency(
      '  - id: head\n    concurrencyLimit: 1\n  - id: batches\n    concurrencyLimit: 2\n  - id: tail\n    concurrencyLimit: 1\n',
      9,
    ),
    '  - id: head\n    concurrencyLimit: 1\n  - id: batches\n    concurrencyLimit: 9\n  - id: tail\n    concurrencyLimit: 1\n',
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

test('scheduleFlowMatches answers true only for the exact uploaded source', async () => {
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
    assert.equal(await orchestration.scheduleFlowMatches(id, document), true);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].method, 'GET');
    assert.equal(
      stub.requests[0].url,
      `/api/v1/main/flows/campus.application/${id}?source=true`,
    );
    assert.equal(flows.has(id), true, 'The source check deletes nothing.');

    const replacement = JSON.stringify({
      id,
      namespace: 'campus.application',
      tasks: [{ id: 'replacement' }],
    });
    flows.set(id, replacement);
    assert.equal(await orchestration.scheduleFlowMatches(id, document), false);
    assert.equal(flows.get(id), replacement);

    assert.equal(
      await orchestration.scheduleFlowMatches(
        'schedule-22222222-2222-4222-8222-222222222222',
        document,
      ),
      false,
    );
    await assert.rejects(() =>
      orchestration.scheduleFlowMatches('Bad', document),
    );
    await assert.rejects(() => orchestration.scheduleFlowMatches(id, ''));
  } finally {
    await stub.close();
  }
});

test('deployDetailExpiryFlow uploads the packaged expiry schedule flow once (G13)', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    await orchestration.deployDetailExpiryFlow();
    const posts = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.equal(posts.length, 1);
    assert.match(posts[0].body, /^id: job_detail_expiry$/m);
    assert.match(
      posts[0].body,
      /type: io\.kestra\.plugin\.core\.trigger\.Schedule/,
    );
    assert.match(posts[0].body, /cron: '\*\/5 \* \* \* \*'/);
    assert.equal(
      stub.requests.filter(
        (request) =>
          request.method === 'GET' &&
          request.url ===
            '/api/v1/main/flows/campus.application/job_detail_expiry',
      ).length,
      1,
    );
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('deployJobFlows uploads the batch and job flows with the given setting', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    await orchestration.deployJobFlows(6, 'job_execution');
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
    await assert.rejects(() =>
      orchestration.deployJobFlows(0, 'job_execution'),
    );
    await assert.rejects(() =>
      orchestration.deployJobFlows(65, 'job_execution'),
    );
    assert.equal(stub.requests.length, before);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('deployJobFlows of a poll workflow uploads the batch and poll flows', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    await orchestration.deployJobFlows(6, 'job_execution_poll');
    const flows = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.equal(flows.length, 2);
    assert.match(flows[0].body, /^id: job_execution_batch$/m);
    assert.match(flows[1].body, /^id: job_execution_poll$/m);
    assert.match(flows[0].body, /^concurrency:\n {2}limit: 6$/m);
    assert.match(flows[1].body, /^ {4}concurrencyLimit: 6$/m);
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('deployJobFlows refuses an unknown workflow before it deploys', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    for (const workflow of ['job_execution_batch', 'job_execution_other', '']) {
      await assert.rejects(() => orchestration.deployJobFlows(6, workflow));
    }
    assert.deepEqual(stub.requests, []);
  } finally {
    await stub.close();
  }
});

const ENDED_STATES = [
  'SUCCESS',
  'WARNING',
  'FAILED',
  'KILLED',
  'CANCELLED',
  'RETRIED',
  'SKIPPED',
  'RESUBMITTED',
];
const LIVING_STATES = [
  'CREATED',
  'SUBMITTED',
  'RUNNING',
  'PAUSED',
  'RESTARTED',
  'KILLING',
  'QUEUED',
  'RETRYING',
  'BREAKPOINT',
];

test('stuck-jobs: each of the 17 state words and one unknown word gives its answer', async () => {
  const stub = await scriptedKestra((entry, response) => {
    if (entry.url.startsWith('/api/v1/main/executions/search?')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ total: 0, results: [] }));
      return;
    }
    if (entry.url.startsWith('/api/v1/main/executions/')) {
      const id = entry.url.slice('/api/v1/main/executions/'.length);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ state: { current: id } }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  try {
    const orchestration = await starter(stub);
    const words = [...ENDED_STATES, ...LIVING_STATES];
    assert.equal(words.length, 17);
    assert.equal(new Set(words).size, 17);
    for (const word of words) {
      assert.equal(
        await orchestration.jobFlowEnded(word, false),
        ENDED_STATES.includes(word),
        word,
      );
    }
    assert.equal(await orchestration.jobFlowEnded('MYSTERY', false), false);
    const searches = stub.requests.filter((request) =>
      request.url.startsWith('/api/v1/main/executions/search?'),
    );
    assert.equal(searches.length, ENDED_STATES.length);
    for (const request of searches) {
      const query = new URL(request.url, 'http://kestra.example');
      assert.equal(query.searchParams.get('size'), '1');
      assert.deepEqual(query.searchParams.getAll('state'), LIVING_STATES);
      assert.ok(
        ENDED_STATES.includes(query.searchParams.get('triggerExecutionId')),
      );
    }
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: a failed parent with a living batch flow stays running', async () => {
  const stub = await scriptedKestra((entry, response) => {
    if (entry.url.startsWith('/api/v1/main/executions/search?')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ total: 1, results: [{ id: 'batch-1' }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ state: { current: 'FAILED' } }));
  });
  try {
    const orchestration = await starter(stub);
    assert.equal(await orchestration.jobFlowEnded('job-parent', false), false);
    const query = new URL(
      stub.requests.find((request) =>
        request.url.startsWith('/api/v1/main/executions/search?'),
      ).url,
      'http://kestra.example',
    );
    assert.equal(query.searchParams.get('triggerExecutionId'), 'job-parent');
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: a 404 of a young row or of a wrong address ends nothing', async () => {
  let healthy = true;
  const stub = await scriptedKestra((entry, response) => {
    if (entry.url === '/api/v1/main/flows/search?size=1') {
      response.writeHead(healthy ? 200 : 404, {
        'content-type': 'application/json',
      });
      response.end(healthy ? '{"results":[]}' : '{}');
      return;
    }
    if (entry.url.startsWith('/api/v1/main/executions/search?')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ total: 0, results: [] }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const healthCalls = () =>
    stub.requests.filter(
      (request) => request.url === '/api/v1/main/flows/search?size=1',
    ).length;
  const searches = () =>
    stub.requests.filter((request) =>
      request.url.startsWith('/api/v1/main/executions/search?'),
    );
  try {
    const orchestration = await starter(stub);
    assert.equal(
      await orchestration.jobFlowEnded('kestra-young', false),
      false,
    );
    assert.equal(healthCalls(), 0, 'a young row asks no health question');
    assert.equal(searches().length, 0, 'a young row asks no child search');
    healthy = false;
    assert.equal(await orchestration.jobFlowEnded('kestra-old', true), false);
    assert.equal(healthCalls(), 1, 'a wrong address fails the health check');
    assert.equal(searches().length, 0, 'a failed health asks no child search');
    healthy = true;
    assert.equal(await orchestration.jobFlowEnded('kestra-old', true), true);
    assert.equal(healthCalls(), 2, 'an old row of a healthy Kestra ends');
    assert.equal(
      searches().length,
      1,
      'an old row of a healthy Kestra asks for living batch flows',
    );
    const query = new URL(searches()[0].url, 'http://kestra.example');
    assert.equal(query.searchParams.get('triggerExecutionId'), 'kestra-old');
    assert.equal(query.searchParams.get('size'), '1');
    assert.deepEqual(query.searchParams.getAll('state'), LIVING_STATES);
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: an old 404 with a living child takes no try and one start after it ends', async () => {
  const { JobService } = await import(jobServiceBundle);
  const layout = await packagedLayout();
  const original = process.cwd();
  let children = [{ state: 'QUEUED' }];
  let searchFault;
  const stub = await scriptedKestra((entry, response) => {
    if (entry.url === '/api/v1/main/executions/kestra-old') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    if (entry.url === '/api/v1/main/flows/search?size=1') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"results":[]}');
      return;
    }
    if (entry.url.startsWith('/api/v1/main/executions/search?')) {
      if (searchFault === 500) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      if (searchFault === 'unreadable') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"total":"zero"}');
        return;
      }
      const query = new URL(entry.url, 'http://kestra.example');
      const states = query.searchParams.getAll('state');
      const living =
        query.searchParams.get('triggerExecutionId') === 'kestra-old'
          ? children.filter((child) => states.includes(child.state))
          : [{}];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ total: living.length, results: living.slice(0, 1) }),
      );
      return;
    }
    if (
      entry.method === 'GET' &&
      entry.url === '/api/v1/main/flows/campus.application/job_finalize'
    ) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    if (entry.method === 'POST' && entry.url === '/api/v1/main/flows') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    if (
      entry.method === 'POST' &&
      entry.url === '/api/v1/main/executions/campus.application/job_finalize'
    ) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"id":"finalize-1"}');
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const row = {
    customerId: identity.customerId,
    jobId: identity.jobId,
    correlationId: identity.correlationId,
    executionId: '44444444-4444-4444-8444-444444444444',
    kestraExecutionId: 'kestra-old',
    tries: 0,
    old: true,
  };
  const recorded = [];
  const database = {
    connection: {
      query: async (text, values = []) => {
        if (text.includes('cc.claim_open_executions'))
          return { rows: [{ result: [{ ...row }] }] };
        if (text.includes('cc.record_end_try')) {
          recorded.push(values);
          return { rows: [{ result: true }] };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
  try {
    process.chdir(layout);
    const orchestration = await starter(stub);
    const service = new JobService({
      database,
      cache: { publish: async () => 1, increment: async () => 1 },
      orchestration,
      logger: { log: () => undefined },
    });
    const starts = () =>
      stub.requests.filter(
        (request) =>
          request.method === 'POST' &&
          request.url ===
            '/api/v1/main/executions/campus.application/job_finalize',
      ).length;
    for (const state of ['QUEUED', 'RUNNING']) {
      children = [{ state }];
      assert.equal(await service.finishEndedJobs(), true, state);
      assert.deepEqual(recorded, [], `${state}: no try while a child lives`);
      assert.equal(starts(), 0, `${state}: no start while a child lives`);
    }
    const search = new URL(
      stub.requests.find((request) =>
        request.url.startsWith('/api/v1/main/executions/search?'),
      ).url,
      'http://kestra.example',
    );
    assert.equal(search.searchParams.get('triggerExecutionId'), 'kestra-old');
    assert.equal(search.searchParams.get('size'), '1');
    assert.deepEqual(search.searchParams.getAll('state'), LIVING_STATES);
    children = [];
    for (const fault of [500, 'unreadable']) {
      searchFault = fault;
      assert.equal(await service.finishEndedJobs(), true, String(fault));
      assert.deepEqual(recorded, [], `${fault}: a failed search takes no try`);
      assert.equal(starts(), 0, `${fault}: a failed search starts nothing`);
    }
    searchFault = undefined;
    assert.equal(await service.finishEndedJobs(), true);
    assert.deepEqual(recorded, [[row.executionId, row.tries]]);
    assert.equal(starts(), 1, 'one start after the child ended');
    assert.equal(
      stub.requests.some((request) =>
        /restart|replay/i.test(
          new URL(request.url, 'http://kestra.example').pathname,
        ),
      ),
      false,
      'the start never uses a Kestra restart or replay',
    );
  } finally {
    process.chdir(original);
    await stub.close();
  }
});

test('stuck-jobs: 401, 500, a timeout, and an unreadable body end nothing', async () => {
  const stub = await scriptedKestra((entry, response) => {
    if (entry.url.endsWith('/job-401')) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    if (entry.url.endsWith('/job-500')) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    if (entry.url.endsWith('/job-timeout')) return;
    if (entry.url.endsWith('/job-cut')) {
      response.writeHead(200, { 'content-length': '1000' });
      response.write('{"state":');
      response.destroy();
      return;
    }
    if (entry.url.endsWith('/job-badbody')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{not json');
      return;
    }
    if (entry.url.endsWith('/job-badshape')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"state":{}}');
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  try {
    const orchestration = await starter(stub);
    for (const id of [
      'job-401',
      'job-500',
      'job-cut',
      'job-badbody',
      'job-badshape',
    ]) {
      await assert.rejects(
        () => orchestration.jobFlowEnded(id, false),
        (error) => error !== null && typeof error === 'object',
        id,
      );
    }
    await assert.rejects(
      () => orchestration.jobFlowEnded('job-timeout', false),
      /timed out/,
    );
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: a body above 8 MB ends nothing', async () => {
  const stub = await scriptedKestra((entry, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        state: { current: 'FAILED' },
        padding: 'x'.repeat(8 * 1024 * 1024 + 1024),
      }),
    );
  });
  try {
    const orchestration = await starter(stub);
    await assert.rejects(
      () => orchestration.jobFlowEnded('job-large', false),
      /size limit/,
    );
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: a state of 1 MB is read, and each other call keeps 64 KB', async () => {
  const padding = 'x'.repeat(1024 * 1024);
  const oversized = JSON.stringify({ padding: 'y'.repeat(70000) });
  const stub = await scriptedKestra((entry, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    if (entry.url.startsWith('/api/v1/main/executions/search?')) {
      const query = new URL(entry.url, 'http://kestra.example');
      if (query.searchParams.get('triggerExecutionId') === 'job-big-search') {
        response.end(oversized);
      } else {
        response.end(JSON.stringify({ total: 0, results: [] }));
      }
      return;
    }
    if (entry.url === '/api/v1/main/flows/search?size=1') {
      response.end(oversized);
      return;
    }
    if (entry.url === '/api/v1/main/executions/job-big-state') {
      response.end(JSON.stringify({ state: { current: 'FAILED' }, padding }));
      return;
    }
    if (entry.url === '/api/v1/main/executions/job-big-search') {
      response.end(JSON.stringify({ state: { current: 'FAILED' } }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  try {
    const orchestration = await starter(stub);
    assert.equal(
      await orchestration.jobFlowEnded('job-big-state', false),
      true,
      'the execution read accepts 1 MB',
    );
    await assert.rejects(
      () => orchestration.healthy(),
      /size limit/,
      'the health read keeps 64 KB',
    );
    await assert.rejects(
      () => orchestration.jobFlowEnded('job-big-search', false),
      /size limit/,
      'the batch search read keeps 64 KB',
    );
  } finally {
    await stub.close();
  }
});

test('stuck-jobs: startJobFinalize deploys job_finalize and starts it with the four IDs', async () => {
  const layout = await packagedLayout();
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    process.chdir(layout);
    const ids = {
      customerId: identity.customerId,
      jobId: identity.jobId,
      correlationId: identity.correlationId,
      executionId: '44444444-4444-4444-8444-444444444444',
    };
    let executionId;
    try {
      executionId = await orchestration.startJobFinalize(ids);
    } catch (error) {
      assert.fail(`startJobFinalize failed: ${error.message}`);
    }
    const posts = stub.requests.filter(
      (request) =>
        request.method === 'POST' && request.url === '/api/v1/main/flows',
    );
    assert.equal(posts.length, 1);
    assert.match(posts[0].body, /^id: job_finalize$/m);
    assert.match(posts[0].body, /^concurrency:\n {2}limit: 1$/m);
    assert.match(posts[0].body, /^ {2}behavior: QUEUE$/m);
    assert.equal(/\n\s*retry:/.test(posts[0].body), false);
    assert.match(posts[0].body, /"failed":\s*true/);
    const [execution] = executionRequests(stub.requests);
    assert.ok(execution, 'startJobFinalize started the flow.');
    assert.equal(
      execution.url,
      '/api/v1/main/executions/campus.application/job_finalize',
    );
    assert.deepEqual(
      [...execution.body.matchAll(/name="([^"]+)"/g)].map((match) => match[1]),
      ['customerId', 'jobId', 'correlationId', 'executionId'],
    );
    assert.equal(field(execution.body, 'customerId'), ids.customerId);
    assert.equal(field(execution.body, 'jobId'), ids.jobId);
    assert.equal(field(execution.body, 'correlationId'), ids.correlationId);
    assert.equal(field(execution.body, 'executionId'), ids.executionId);
    assert.equal(executionId, execution.executionId);
    assert.equal(
      stub.requests.some((request) => /restart|replay/i.test(request.url)),
      false,
      'the start never uses a Kestra restart or replay',
    );
  } finally {
    process.chdir(repo);
    await stub.close();
  }
});

test('stuck-jobs: startJobFinalize refuses invalid IDs before it deploys', async () => {
  const stub = await kestraStub();
  try {
    const orchestration = await starter(stub);
    const ids = {
      customerId: identity.customerId,
      jobId: identity.jobId,
      correlationId: identity.correlationId,
      executionId: '44444444-4444-4444-8444-444444444444',
    };
    for (const broken of [
      { ...ids, jobId: 'not-a-uuid' },
      { ...ids, executionId: 'not-a-uuid' },
      { ...ids, customerId: '../C0123456' },
    ]) {
      await assert.rejects(() => orchestration.startJobFinalize(broken));
    }
    assert.deepEqual(stub.requests, []);
  } finally {
    await stub.close();
  }
});
