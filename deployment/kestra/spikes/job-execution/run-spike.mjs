#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  kestraImage,
  postgresImage,
} from '../../../profiles/all-docker/render.mjs';

/**
 * Kestra job execution spike. One command per question:
 *   node deployment/kestra/spikes/job-execution/run-spike.mjs s1|s2|s3|s4
 *
 * The runner starts PostgreSQL, the pinned Kestra image, and mock-steps.mjs on a
 * throwaway network. Every container, network, and volume carries the run ID.
 * The finally path removes only those names. Run output goes under the ignored
 * dist folder or CC_SPIKE_OUTPUT_DIR. Credentials are generated per run and are
 * never printed or stored in the result files.
 */
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const flowDir = join(here, 'flows');
const outputDir =
  process.env.CC_SPIKE_OUTPUT_DIR ?? join(repoRoot, 'dist/kestra-job-execution-spike');
const question = process.argv[2];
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

const nodeImage = (await readFile(join(repoRoot, 'deployment/images/api.Dockerfile'), 'utf8'))
  .match(/^FROM (node:\S+)/m)[1];
const runtime = JSON.parse(
  await readFile(join(repoRoot, 'deployment/kestra/runtime.json'), 'utf8'),
);

async function waitFor(readiness, label, attempts = 240, diagnostics) {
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

function flowSource(name) {
  return readFile(join(flowDir, name), 'utf8');
}

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const value = key(item);
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(item);
  }
  return groups;
}

function maxOverlap(intervals) {
  const events = [];
  for (const [start, end] of intervals) {
    events.push([start, 1], [end, -1]);
  }
  events.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let active = 0;
  let highest = 0;
  for (const [, change] of events) {
    active += change;
    highest = Math.max(highest, active);
  }
  return highest;
}

function iso(value) {
  return typeof value === 'number' ? new Date(value).toISOString() : value;
}

async function main() {
  if (!['s1', 's2', 's3', 's3sizing', 's4', 's4schedule'].includes(question)) {
    throw new Error('Usage: node deployment/kestra/spikes/job-execution/run-spike.mjs s1|s2|s3|s3sizing|s4|s4schedule');
  }
  await mkdir(outputDir, { recursive: true });
  const runId = `ccspike-${randomBytes(4).toString('hex')}`;
  const names = {
    network: runId,
    postgres: `${runId}-postgres`,
    kestra: `${runId}-kestra`,
    mock: `${runId}-mock`,
    postgresVolume: `${runId}-pg`,
  };
  const directory = await mkdtemp(join(tmpdir(), `${runId}-`));
  const runtimeDirectory = join(directory, 'kestra-runtime');
  const storage = join(directory, 'kestra-storage');
  const auth = {
    username: 'spike@example.invalid',
    password: `Spike1${randomBytes(12).toString('base64url')}`,
  };
  const databasePassword = randomBytes(24).toString('hex');
  const dispatchSecret = randomBytes(24).toString('base64url');
  const secrets = [auth.password, databasePassword, dispatchSecret];
  const redact = (text) =>
    secrets.reduce(
      (value, secret) => value.replaceAll(secret, '[redacted]'),
      String(text),
    );
  let origin;
  let mockOrigin;
  let authorization;
  let cleanupDone = false;

  const stop = async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const name of [names.mock, names.kestra, names.postgres]) {
      try {
        // The volume flag removes an anonymous volume declared by the image.
        docker('rm', '-f', '--volumes', name);
      } catch {
        /* The container did not start. */
      }
    }
    try {
      docker('network', 'rm', names.network);
    } catch {
      /* The network was not created. */
    }
    try {
      docker('volume', 'rm', '-f', names.postgresVolume);
    } catch {
      /* The volume was not created. */
    }
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  };

  const startFixture = async () => {
    for (const image of [kestraImage, postgresImage, nodeImage]) {
      try {
        docker('image', 'inspect', image);
      } catch {
        assert.fail(`The required image is missing: ${image}`);
      }
    }
    await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
    await mkdir(storage, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, 'auth.json'), JSON.stringify(auth), {
      mode: 0o600,
    });
    await writeFile(join(directory, 'database-password'), databasePassword, {
      mode: 0o600,
    });
    await writeFile(join(directory, 'dispatch-secret'), dispatchSecret, {
      mode: 0o600,
    });
    authorization = `Basic ${Buffer.from(
      `${auth.username}:${auth.password}`,
    ).toString('base64')}`;

    docker('network', 'create', names.network);
    docker('volume', 'create', names.postgresVolume);
    docker(
      'run',
      '-d',
      '--name',
      names.postgres,
      '--network',
      names.network,
      '-e',
      'POSTGRES_DB=kestra',
      '-e',
      'POSTGRES_USER=kestra',
      '-e',
      `POSTGRES_PASSWORD=${databasePassword}`,
      '-v',
      `${names.postgresVolume}:/var/lib/postgresql`,
      postgresImage,
    );
    await waitFor(
      () => {
        docker('exec', names.postgres, 'pg_isready', '-U', 'kestra', '-d', 'kestra');
        return true;
      },
      'PostgreSQL',
      120,
    );
    execFileSync(process.execPath, [join(repoRoot, 'deployment/kestra/render-config.mjs')], {
      stdio: 'pipe',
      env: {
        ...process.env,
        CC_KESTRA_PROFILE: 'all-docker',
        CC_KESTRA_RUNTIME_DIR: runtimeDirectory,
        CC_KESTRA_RUNTIME_MOUNT_PATH: runtimeDirectory,
        CC_KESTRA_AUTH_FILE: join(directory, 'auth.json'),
        CC_KESTRA_DATABASE_PASSWORD_FILE: join(directory, 'database-password'),
        CC_KESTRA_DATABASE_URL: `jdbc:postgresql://${names.postgres}:5432/kestra`,
        CC_KESTRA_DATABASE_USERNAME: 'kestra',
        CC_KESTRA_URL: 'http://kestra:8080',
        CC_KESTRA_WORKER_BASE_URL: 'http://mock:9000',
        CC_KESTRA_WORKER_DISPATCH_SECRET_FILE: join(directory, 'dispatch-secret'),
        CC_KESTRA_TERMINATION_GRACE_PERIOD: '3s',
      },
    });
    const environment = JSON.parse(
      await readFile(join(runtimeDirectory, 'runtime-environment.json'), 'utf8'),
    );
    const envFile = join(directory, 'kestra.env');
    await writeFile(
      envFile,
      Object.entries(environment)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
      { mode: 0o600 },
    );
    docker(
      'run',
      '-d',
      '--name',
      names.mock,
      '--network',
      names.network,
      '--network-alias',
      'mock',
      '-p',
      '127.0.0.1::9000',
      '-v',
      `${here}:/spike:ro`,
      '-e',
      'MOCK_PORT=9000',
      nodeImage,
      'node',
      '/spike/mock-steps.mjs',
    );
    mockOrigin = `http://127.0.0.1:${Number(
      docker('port', names.mock, '9000/tcp').split(':').at(-1),
    )}`;
    await waitFor(async () => {
      const response = await fetch(`${mockOrigin}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    }, 'The step mock');
    docker(
      'run',
      '-d',
      '--name',
      names.kestra,
      '--network',
      names.network,
      '--user',
      `${process.getuid()}:${process.getgid()}`,
      '-p',
      '127.0.0.1::8080',
      '--env-file',
      envFile,
      '-v',
      `${runtimeDirectory}:${runtimeDirectory}:ro`,
      '-v',
      `${storage}:/app/storage`,
      kestraImage,
      'server',
      'standalone',
      '--config',
      join(runtimeDirectory, 'application.yaml'),
    );
    origin = `http://127.0.0.1:${Number(
      docker('port', names.kestra, '8080/tcp').split(':').at(-1),
    )}`;
    await waitForReady('Kestra');
  };

  const waitForReady = async (label) => {
    await waitFor(
      async () => {
        const response = await fetch(`${origin}/api/v1/main/flows/search?size=1`, {
          headers: { authorization },
          signal: AbortSignal.timeout(2000),
        });
        return response.ok;
      },
      label,
      360,
      () =>
        docker('ps', '-a', '--filter', `name=${names.kestra}`, '--format', '{{.Status}}') +
        '\nport: ' +
        docker('port', names.kestra, '8080/tcp') +
        '\n' +
        docker('logs', names.kestra, '--tail', '120'),
    );
  };

  const api = async (method, path, options = {}) => {
    const headers = { authorization };
    let body;
    if (options.yaml !== undefined) {
      headers['content-type'] = 'application/x-yaml';
      body = options.yaml;
    } else if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      body = options.form;
    }
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(options.timeout ?? 30000),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, text, body: parsed };
  };

  const expect = (response, expected, label) => {
    assert.ok(
      [expected].flat().includes(response.status),
      `${label}: ${response.status} ${response.text.slice(0, 2000)}`,
    );
    return response;
  };

  const uploadFlow = async (name) => {
    const response = await api('POST', '/api/v1/main/flows', {
      yaml: await flowSource(name),
    });
    expect(response, 200, `Upload ${name}`);
    return response.body;
  };

  const uploadSource = async (source, label) => {
    const response = await api('POST', '/api/v1/main/flows', { yaml: source });
    expect(response, 200, label);
    return response.body;
  };

  const updateSource = async (namespace, id, source, label) => {
    const response = await api(
      'PUT',
      `/api/v1/main/flows/${namespace}/${id}`,
      { yaml: source },
    );
    expect(response, [200, 201], label);
    return response.body;
  };

  const deleteFlow = async (namespace, id, label) => {
    const response = await api('DELETE', `/api/v1/main/flows/${namespace}/${id}`);
    expect(response, [200, 204], label);
    return response;
  };

  const disableFlow = async (namespace, id, source, label) => {
    const direct = await api(
      'POST',
      `/api/v1/main/flows/${namespace}/${id}/disable`,
    );
    if ([200, 204].includes(direct.status)) return { method: 'POST /disable', response: direct };
    const disabled = source.replace(
      /^namespace: .*$/m,
      (line) => `${line}\ndisabled: true`,
    );
    const updated = await updateSource(namespace, id, disabled, label);
    return { method: 'PUT disabled: true', response: updated };
  };

  const startFlow = async (flowId, inputs = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(inputs)) {
      form.set(key, String(value));
    }
    const response = await api(
      'POST',
      `/api/v1/main/executions/campus.spike/${flowId}`,
      { form },
    );
    expect(response, 200, `Start ${flowId}`);
    return response.body.id;
  };

  const execution = async (executionId) => {
    const response = await api(
      'GET',
      `/api/v1/main/executions/${executionId}`,
      { timeout: 10000 },
    );
    expect(response, 200, `Execution ${executionId}`);
    return response.body;
  };

  const waitForState = async (executionId, expected, timeoutMs = 300000) => {
    const accepted = [expected].flat();
    const deadline = Date.now() + timeoutMs;
    let current = '';
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await execution(executionId);
        current = last.state.current;
      } catch {
        /* Retry while the execution record settles. */
      }
      if (terminal.has(current)) {
        assert.ok(
          accepted.includes(current),
          `Execution ${executionId} ended ${current}.\n${JSON.stringify(last, null, 2)}`,
        );
        return last;
      }
      await delay(1000);
    }
    assert.fail(`Execution ${executionId} did not end. Last state ${current}.`);
  };

  const listExecutions = async (flowId, size = 100) => {
    const response = await api(
      'GET',
      `/api/v1/main/executions?namespace=campus.spike&flowId=${encodeURIComponent(
        flowId,
      )}&size=${size}`,
      { timeout: 15000 },
    );
    expect(response, 200, `List ${flowId}`);
    const body = response.body;
    const items = Array.isArray(body)
      ? body
      : body?.results ?? body?.content ?? [];
    return items.filter(
      (item) => item.flowId === flowId && item.namespace === 'campus.spike',
    );
  };

  const records = async () => {
    const response = await fetch(`${mockOrigin}/__records`, {
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.json();
    return body.records.filter((record) => !record.path.startsWith('/__'));
  };

  const reset = async () => {
    await fetch(`${mockOrigin}/__reset`, { method: 'POST' }).catch(() => undefined);
  };

  const control = async (payload) => {
    const response = await fetch(`${mockOrigin}/__control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200, 'Mock control');
    return response.json();
  };

  const psql = (sql) =>
    docker(
      'exec',
      '-e',
      `PGPASSWORD=${databasePassword}`,
      names.postgres,
      'psql',
      '-U',
      'kestra',
      '-d',
      'kestra',
      '-t',
      '-A',
      '-c',
      sql,
    );

  const restart = async (mode) => {
    const stoppedAt = Date.now();
    if (mode === 'kill') {
      docker('kill', names.kestra);
    } else {
      docker('stop', '--time', '5', names.kestra);
    }
    return { stoppedAt: iso(stoppedAt), mode };
  };

  const startKestra = async () => {
    docker('start', names.kestra);
    // A restarted container can take a new random host port. Re-read it.
    origin = `http://127.0.0.1:${Number(
      docker('port', names.kestra, '8080/tcp').split(':').at(-1),
    )}`;
    const startedAt = Date.now();
    await waitForReady('Kestra after restart');
    return { startedAt: iso(startedAt), readyAt: iso(Date.now()) };
  };

  const taskRunState = (detail, taskId) => {
    const runs = (detail.taskRunList ?? []).filter((run) => run.taskId === taskId);
    return runs.map((run) => ({
      state: run.state?.current,
      iteration: run.iteration,
      histories: run.state?.histories?.map((entry) => ({
        state: entry.state,
        date: entry.date,
      })),
    }));
  };

  const history = (detail) =>
    (detail.state?.histories ?? []).map((entry) => ({
      state: entry.state,
      date: entry.date,
    }));

  const result = {
    question,
    checkedAt: iso(Date.now()),
    kestra: { version: runtime.version, image: kestraImage },
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      docker: docker('version', '--format', '{{.Server.Version}}'),
    },
    runId,
  };

  const writeResult = async (payload) => {
    const path = join(outputDir, `${question}.json`);
    await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return path;
  };

  const captureFailure = async (error) => {
    try {
      const recordsNow = mockOrigin ? await records() : [];
      let logs = '';
      try {
        logs = redact(docker('logs', names.kestra, '--tail', '200'));
      } catch {
        logs = 'The Kestra container did not start.';
      }
      await writeResult({
        ...result,
        status: 'FAILED',
        error: redact(error.stack ?? error.message),
        records: recordsNow,
        kestraLogTail: logs,
      });
    } catch (captureError) {
      process.stderr.write(`${redact(captureError.stack ?? captureError.message)}\n`);
    }
  };

  try {
    await startFixture();

    if (question === 's1') {
      for (const name of [
        's1-job.yaml',
        's1-job-finally.yaml',
        's1-job-allow-failure.yaml',
      ]) {
        await uploadFlow(name);
      }
      const runS1 = async () => {
        const s1 = { command: 'node deployment/kestra/spikes/job-execution/run-spike.mjs s1' };

        await reset();
        await control({ batches: 5, failBatch: null, holdMs: 300, pollDoneAt: 10 });
        const successId = await startFlow('s1_job', { jobId: 's1-success' });
        const success = await waitForState(successId, 'SUCCESS', 120000);
        const successRecords = (await records()).filter(
          (record) => record.body?.executionId === successId,
        );
        const batchSteps = ['updateApiData', 'verifyApiData', 'updateEntityCache'];
        const stepGroups = groupBy(
          successRecords.filter((record) => batchSteps.includes(record.body?.step)),
          (record) => String(record.body.batch),
        );
        const batchIntervals = [];
        const batchOrders = [];
        for (const [batch, calls] of [...stepGroups.entries()].sort(
          (left, right) => Number(left[0]) - Number(right[0]),
        )) {
          const ordered = [...calls].sort((left, right) => left.startedAt - right.startedAt);
          batchIntervals.push([
            ordered[0].startedAt,
            Math.max(...ordered.map((call) => call.endedAt ?? call.startedAt)),
          ]);
          batchOrders.push({
            batch,
            steps: ordered.map((call) => call.body.step),
            startedAt: iso(ordered[0].startedAt),
            endedAt: iso(Math.max(...ordered.map((call) => call.endedAt ?? call.startedAt))),
          });
        }
        const finalize = successRecords.find((record) => record.body?.step === 'finalize');
        const lastBatchEnd = Math.max(...batchIntervals.map(([, end]) => end));
        s1.success = {
          executionId: successId,
          state: success.state.current,
          valuesExpression: '{{ outputs.split.body }}',
          splitAnswer: successRecords.find((record) => record.body?.step === 'split')?.body,
          batchOrders,
          highestConcurrentBatches: maxOverlap(batchIntervals),
          finalizeStartedAt: finalize ? iso(finalize.startedAt) : null,
          lastBatchEndedAt: iso(lastBatchEnd),
          finalizeAfterLastBatch: finalize ? finalize.startedAt >= lastBatchEnd : false,
          finalizeBody: finalize?.body ?? null,
        };

        await reset();
        await control({
          batches: 5,
          failBatch: 2,
          holdMs: 0,
          holdByBatch: { 1: 10000 },
          pollDoneAt: 10,
        });
        const failureId = await startFlow('s1_job', { jobId: 's1-failure' });
        const failure = await waitForState(failureId, 'FAILED', 120000);
        // Let the held batch 1 calls finish so the log records their end time.
        await delay(11000);
        const failureRecords = (await records()).filter(
          (record) => record.body?.executionId === failureId,
        );
        const failureUpdates = failureRecords.filter(
          (record) => record.body?.step === 'updateApiData',
        );
        const batchesWithUpdateCall = [
          ...new Set(failureUpdates.map((record) => String(record.body.batch))),
        ].sort();
        const completedUpdates = [
          ...new Set(
            failureUpdates
              .filter((record) => record.status === 200)
              .map((record) => String(record.body.batch)),
          ),
        ].sort();
        const batch2Attempts = failureUpdates.filter(
          (record) => String(record.body.batch) === '2',
        );
        const errorFinalize = failureRecords.find(
          (record) =>
            record.body?.step === 'finalize' && record.body?.failed === true,
        );
        const inFlightAtError = errorFinalize
          ? failureRecords.filter(
              (record) =>
                record.body?.batch !== undefined &&
                record.startedAt < errorFinalize.startedAt &&
                (record.endedAt === null ||
                  record.endedAt > errorFinalize.startedAt),
            )
          : [];
        const batch1Calls = failureRecords.filter(
          (record) => String(record.body?.batch) === '1',
        );
        const batch1End = batch1Calls.length &&
          batch1Calls.every((record) => record.endedAt !== null)
          ? Math.max(...batch1Calls.map((record) => record.endedAt))
          : null;
        s1.failure = {
          executionId: failureId,
          state: failure.state.current,
          batchesWithUpdateCall,
          batchesWithCompletedUpdate: completedUpdates,
          batchesWithoutCall: ['0', '1', '2', '3', '4'].filter(
            (batch) => !batchesWithUpdateCall.includes(batch),
          ),
          batch2Attempts: batch2Attempts.length,
          batch2Statuses: batch2Attempts.map((record) => record.status),
          errorFinalizeStartedAt: errorFinalize ? iso(errorFinalize.startedAt) : null,
          errorFinalizeBody: errorFinalize?.body ?? null,
          inFlightAtErrorFinalize: inFlightAtError.map((record) => ({
            path: record.path,
            batch: record.body?.batch,
            startedAt: iso(record.startedAt),
            endedAt: record.endedAt === null ? null : iso(record.endedAt),
          })),
          batch1LastCallEndedAt: batch1End ? iso(batch1End) : null,
          errorBranchWaitedForInFlight: inFlightAtError.length === 0,
          mainFinalizeRan: failureRecords.some(
            (record) => record.body?.step === 'finalize' && record.body?.failed === false,
          ),
          calls: failureRecords
            .filter((record) => record.body?.step !== undefined)
            .map((record) => ({
              path: record.path,
              step: record.body.step,
              batch: record.body.batch,
              status: record.status,
              startedAt: iso(record.startedAt),
              endedAt: record.endedAt === null ? null : iso(record.endedAt),
            })),
          taskRunStates: taskRunState(failure, 'batches'),
        };

        await reset();
        await control({
          batches: 5,
          failBatch: 2,
          holdMs: 0,
          holdByBatch: { 1: 5000 },
          pollDoneAt: 10,
        });
        const allowId = await startFlow('s1_job_allow_failure', {
          jobId: 's1-allow-failure',
        });
        const allow = await waitForState(allowId, ['SUCCESS', 'WARNING', 'FAILED'], 120000);
        await delay(6000);
        const allowRecords = (await records()).filter(
          (record) => record.body?.executionId === allowId,
        );
        const allowMainFinalize = allowRecords.find(
          (record) => record.body?.step === 'finalize' && record.body?.failed === false,
        );
        const allowBatchCalls = allowRecords.filter((record) =>
          ['updateApiData', 'verifyApiData', 'updateEntityCache'].includes(
            record.body?.step,
          ),
        );
        const allowLastBatchEnd = allowBatchCalls.length &&
          allowBatchCalls.every((record) => record.endedAt !== null)
          ? Math.max(...allowBatchCalls.map((record) => record.endedAt))
          : null;
        const allowTaskRuns = taskRunState(allow, 'batches');
        const allowEndedAt = allowTaskRuns[0]?.histories?.find(
          (entry) => entry.state === 'WARNING' || entry.state === 'FAILED',
        )?.date;
        const allowInFlightAtEnd = allowEndedAt
          ? allowBatchCalls.filter(
              (record) =>
                record.startedAt < Date.parse(allowEndedAt) &&
                (record.endedAt === null ||
                  record.endedAt > Date.parse(allowEndedAt)),
            )
          : [];
        s1.allowFailure = {
          executionId: allowId,
          state: allow.state.current,
          mainFinalizeRan: Boolean(allowMainFinalize),
          mainFinalizeAfterLastBatch: allowMainFinalize && allowLastBatchEnd
            ? allowMainFinalize.startedAt >= allowLastBatchEnd
            : null,
          updateAttempts: allowRecords.filter(
            (record) => record.body?.step === 'updateApiData',
          ).length,
          completedBatches: [
            ...new Set(
              allowRecords
                .filter((record) => record.body?.step === 'updateEntityCache')
                .map((record) => String(record.body.batch)),
            ),
          ].sort(),
          inFlightWhenForEachEnded: allowInFlightAtEnd.map((record) => ({
            path: record.path,
            batch: record.body?.batch,
            startedAt: iso(record.startedAt),
            endedAt: record.endedAt === null ? null : iso(record.endedAt),
          })),
          calls: allowBatchCalls.map((record) => ({
            path: record.path,
            batch: record.body.batch,
            status: record.status,
            startedAt: iso(record.startedAt),
            endedAt: record.endedAt === null ? null : iso(record.endedAt),
          })),
          failureTaskRunStates: allowTaskRuns,
        };

        await reset();
        await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 10 });
        const finallyId = await startFlow('s1_job_finally', { jobId: 's1-finally' });
        const finallySuccess = await waitForState(finallyId, 'SUCCESS', 120000);
        const finallyRecords = (await records()).filter(
          (record) => record.body?.executionId === finallyId,
        );
        s1.finallySuccess = {
          executionId: finallyId,
          state: finallySuccess.state.current,
          mainFinalize: finallyRecords.some(
            (record) => record.body?.step === 'finalize',
          ),
          finallyProbe: finallyRecords.some(
            (record) => record.body?.step === 'finally',
          ),
          order: finallyRecords
            .filter((record) =>
              ['finalize', 'finally'].includes(record.body?.step),
            )
            .sort((left, right) => left.startedAt - right.startedAt)
            .map((record) => ({
              step: record.body.step,
              startedAt: iso(record.startedAt),
            })),
        };

        await reset();
        await control({
          batches: 5,
          failBatch: 2,
          holdMs: 0,
          holdByBatch: {},
          pollDoneAt: 10,
        });
        const finallyFailureId = await startFlow('s1_job_finally', {
          jobId: 's1-finally-failure',
        });
        const finallyFailure = await waitForState(finallyFailureId, 'FAILED', 120000);
        const finallyFailureRecords = (await records()).filter(
          (record) => record.body?.executionId === finallyFailureId,
        );
        s1.finallyFailure = {
          executionId: finallyFailureId,
          state: finallyFailure.state.current,
          errorFinalize: finallyFailureRecords.some(
            (record) => record.body?.step === 'finalize' && record.body?.failed === true,
          ),
          mainFinalize: finallyFailureRecords.some(
            (record) => record.body?.step === 'finalize' && record.body?.failed === false,
          ),
          finallyProbe: finallyFailureRecords.some(
            (record) => record.body?.step === 'finally',
          ),
          order: finallyFailureRecords
            .filter((record) =>
              ['finalize', 'finally'].includes(record.body?.step),
            )
            .sort((left, right) => left.startedAt - right.startedAt)
            .map((record) => ({
              step: record.body.step,
              failed: record.body.failed,
              startedAt: iso(record.startedAt),
            })),
        };
        return s1;
      };
      result.s1 = await runS1();
    }

    if (question === 's2') {
      await uploadFlow('s2-batch.yaml');
      await uploadFlow('s2-job.yaml');
      await reset();
      await control({ batches: 4, failBatch: null, holdMs: 10000, pollDoneAt: 10 });
      const jobIds = [];
      const startTimes = [];
      for (let index = 1; index <= 3; index += 1) {
        startTimes.push({ jobSeq: String(index), at: iso(Date.now()) });
        jobIds.push(
          await startFlow('s2_job', {
            jobId: `s2-job-${index}`,
            jobSeq: String(index),
          }),
        );
        await delay(1000);
      }
      const jobs = await Promise.all(
        jobIds.map((id) => waitForState(id, 'SUCCESS', 600000)),
      );
      const batchRecords = (await records()).filter((record) =>
        ['updateApiData', 'verifyApiData', 'updateEntityCache'].includes(
          record.body?.step,
        ),
      );
      const batchExecutionIds = [...new Set(batchRecords.map((record) => record.body.executionId))];
      const details = await Promise.all(batchExecutionIds.map((id) => execution(id)));
      const detailById = new Map(details.map((detail) => [detail.id, detail]));
      const intervals = new Map();
      for (const record of batchRecords) {
        const id = record.body.executionId;
        if (!intervals.has(id)) intervals.set(id, [record.startedAt, record.endedAt ?? record.startedAt]);
        const interval = intervals.get(id);
        interval[0] = Math.min(interval[0], record.startedAt);
        interval[1] = Math.max(interval[1], record.endedAt ?? record.startedAt);
      }
      const overview = [...intervals.entries()].map(([id, [start, end]]) => {
        const detail = detailById.get(id);
        const created = detail?.state?.histories?.[0]?.date ?? null;
        const running = (detail?.state?.histories ?? []).find(
          (entry) => entry.state === 'RUNNING',
        )?.date ?? null;
        return {
          executionId: id,
          jobSeq: detail?.inputs?.jobSeq ?? null,
          batch: detail?.inputs?.batch ?? null,
          created,
          running,
          startedAt: iso(start),
          endedAt: iso(end),
        };
      });
      const byJob = groupBy(overview, (entry) => String(entry.jobSeq));
      result.s2 = {
        command: 'node deployment/kestra/spikes/job-execution/run-spike.mjs s2',
        jobs: jobIds.map((id, index) => ({
          executionId: id,
          jobSeq: String(index + 1),
          state: jobs[index].state.current,
          requestedAt: startTimes[index].at,
        })),
        highestConcurrentBatchExecutions: maxOverlap(
          [...intervals.values()],
        ),
        highestPerJob: Object.fromEntries(
          [...byJob.entries()].map(([jobSeq, entries]) => [
            jobSeq,
            maxOverlap(entries.map((entry) => [
              Date.parse(entry.startedAt),
              Date.parse(entry.endedAt),
            ])),
          ]),
        ),
        queueOrder: overview.sort(
          (left, right) => Date.parse(left.created) - Date.parse(right.created),
        ),
        fifo: (() => {
          const byCreated = [...overview].sort(
            (left, right) => Date.parse(left.created) - Date.parse(right.created),
          );
          const byRunning = [...overview].sort(
            (left, right) => Date.parse(left.running) - Date.parse(right.running),
          );
          return byCreated.map((entry) => entry.executionId).join(',') ===
            byRunning.map((entry) => entry.executionId).join(',');
        })(),
        batchExecutionCount: batchExecutionIds.length,
        pollDoneAt: 10,
        holdMs: 10000,
      };
    }

    if (question === 's3') {
      for (const name of [
        's3-pause.yaml',
        's3-loop.yaml',
        's3-inflight.yaml',
        's3-sizing.yaml',
      ]) {
        await uploadFlow(name);
      }
      const s3 = {
        command: 'node deployment/kestra/spikes/job-execution/run-spike.mjs s3',
        pause: {},
        loop: {},
        inflight: {},
        sizing: {},
        maximums: {},
      };

      await reset();
      await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 10 });
      const pauseId = await startFlow('s3_pause', { caseId: 'pause-short-stop' });
      let pauseDetail = null;
      await waitFor(async () => {
        pauseDetail = await execution(pauseId);
        return taskRunState(pauseDetail, 'wait').some(
          (run) => run.state === 'PAUSED' || run.state === 'RUNNING',
        );
      }, 'Pause task', 60);
      const pauseStop = await restart('stop');
      await delay(8000);
      const pauseStart = await startKestra();
      const pauseEnded = await waitForState(pauseId, 'SUCCESS', 300000);
      const pauseRecords = (await records()).filter(
        (record) => record.body?.executionId === pauseId,
      );
      s3.pause.shortStop = {
        executionId: pauseId,
        beforeStop: history(pauseDetail),
        ...pauseStop,
        ...pauseStart,
        afterPauseCalls: pauseRecords
          .filter((record) => record.body?.step === 'afterPause')
          .map((record) => ({
            startedAt: iso(record.startedAt),
            afterReady: record.startedAt >= Date.parse(pauseStart.readyAt),
          })),
        finalState: pauseEnded.state.current,
        finalHistory: history(pauseEnded),
      };

      await reset();
      const expiredId = await startFlow('s3_pause', { caseId: 'pause-expired' });
      let expiredDetail = null;
      await waitFor(async () => {
        expiredDetail = await execution(expiredId);
        return taskRunState(expiredDetail, 'wait').some(
          (run) => run.state === 'PAUSED' || run.state === 'RUNNING',
        );
      }, 'Second Pause task', 60);
      const expiredStop = await restart('stop');
      await delay(130000);
      const expiredStart = await startKestra();
      const expiredReadyAt = Date.parse(expiredStart.readyAt);
      const expiredEnded = await waitForState(expiredId, 'SUCCESS', 300000);
      const expiredResume = history(expiredEnded).find(
        (entry) => Date.parse(entry.date) >= expiredReadyAt && entry.state !== 'PAUSED',
      );
      const expiredRecords = (await records()).filter(
        (record) => record.body?.executionId === expiredId,
      );
      s3.pause.expiredDuringDowntime = {
        executionId: expiredId,
        beforeStop: history(expiredDetail),
        ...expiredStop,
        ...expiredStart,
        resumedAfterReadyAt: expiredResume?.date ?? null,
        resumeDelayAfterReadyMs: expiredResume
          ? Date.parse(expiredResume.date) - expiredReadyAt
          : null,
        afterPauseCalls: expiredRecords
          .filter((record) => record.body?.step === 'afterPause')
          .map((record) => ({
            startedAt: iso(record.startedAt),
            afterReady: record.startedAt >= expiredReadyAt,
          })),
        finalState: expiredEnded.state.current,
        finalHistory: history(expiredEnded),
      };

      await reset();
      const killId = await startFlow('s3_pause', { caseId: 'pause-kill' });
      let killDetail = null;
      await waitFor(async () => {
        killDetail = await execution(killId);
        return taskRunState(killDetail, 'wait').some(
          (run) => run.state === 'PAUSED' || run.state === 'RUNNING',
        );
      }, 'Third Pause task', 60);
      const killStop = await restart('kill');
      await delay(5000);
      const killStart = await startKestra();
      const killReadyAt = Date.parse(killStart.readyAt);
      const killEnded = await waitForState(killId, 'SUCCESS', 300000);
      const killResume = history(killEnded).find(
        (entry) => Date.parse(entry.date) >= killReadyAt && entry.state !== 'PAUSED',
      );
      s3.pause.kill = {
        executionId: killId,
        beforeStop: history(killDetail),
        ...killStop,
        ...killStart,
        resumedAfterReadyAt: killResume?.date ?? null,
        resumeDelayAfterReadyMs: killResume
          ? Date.parse(killResume.date) - killReadyAt
          : null,
        finalState: killEnded.state.current,
        finalHistory: history(killEnded),
      };

      await reset();
      await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 10 });
      const loopId = await startFlow('s3_loop', { caseId: 'loop-restart' });
      let loopCalls = 0;
      await waitFor(async () => {
        loopCalls = (await records()).filter(
          (record) =>
            record.body?.executionId === loopId && record.body?.step === 'poll',
        ).length;
        return loopCalls >= 2;
      }, 'Two poll calls', 120);
      const loopStop = await restart('stop');
      await delay(5000);
      const loopStart = await startKestra();
      const loopEnded = await waitForState(loopId, 'SUCCESS', 600000);
      const loopRecords = (await records()).filter(
        (record) => record.body?.executionId === loopId && record.body?.step === 'poll',
      );
      const rounds = loopRecords.map((record) => record.body?.round);
      s3.loop = {
        executionId: loopId,
        ...loopStop,
        ...loopStart,
        pollCalls: loopRecords.length,
        rounds,
        duplicateRounds: [...new Set(rounds.filter((round, index) => rounds.indexOf(round) !== index))],
        callsAfterRestart: loopRecords.filter(
          (record) => record.startedAt >= Date.parse(loopStart.readyAt),
        ).length,
        finalState: loopEnded.state.current,
        finalHistory: history(loopEnded),
        taskRuns: taskRunState(loopEnded, 'pollLoop'),
      };

      await reset();
      await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 10 });
      const inflightId = await startFlow('s3_inflight', { caseId: 'inflight-restart' });
      await waitFor(async () => {
        const slow = (await records()).filter(
          (record) =>
            record.body?.executionId === inflightId && record.body?.step === 'slow',
        );
        return slow.length >= 1;
      }, 'The in-flight call', 30);
      await delay(2000);
      const inflightStop = await restart('stop');
      await delay(3000);
      const inflightStart = await startKestra();
      const inflightEnded = await waitForState(
        inflightId,
        ['SUCCESS', 'FAILED', 'WARNING', 'KILLED'],
        180000,
      );
      const inflightCalls = (await records()).filter(
        (record) =>
          record.body?.executionId === inflightId && record.body?.step === 'slow',
      );
      s3.inflight = {
        executionId: inflightId,
        ...inflightStop,
        ...inflightStart,
        calls: inflightCalls.map((record) => ({
          startedAt: iso(record.startedAt),
          endedAt: iso(record.endedAt),
          status: record.status,
          afterReady: record.startedAt >= Date.parse(inflightStart.readyAt),
        })),
        callCount: inflightCalls.length,
        finalState: inflightEnded.state.current,
        finalHistory: history(inflightEnded),
        taskRuns: taskRunState(inflightEnded, 'slow'),
      };

      await reset();
      await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 1000000 });
      const sizingId = await startFlow('s3_sizing');
      const sizingEnded = await waitForState(sizingId, 'SUCCESS', 300000);
      const serialized = JSON.stringify(sizingEnded);
      const pollRuns = taskRunState(sizingEnded, 'poll');
      const loopRuns = taskRunState(sizingEnded, 'pollLoop');
      s3.sizing = {
        executionId: sizingId,
        state: sizingEnded.state.current,
        taskRunCount: (sizingEnded.taskRunList ?? []).length,
        pollIterations: pollRuns.length,
        loopTaskRuns: loopRuns.length,
        serializedExecutionBytes: Buffer.byteLength(serialized),
        storedRow: (() => {
          try {
            const tables = psql(
              "select table_name from information_schema.tables where table_schema='public' and table_name ilike '%execution%' order by 1",
            );
            const candidates = tables.split('\n').filter(Boolean);
            const probes = [];
            for (const table of candidates) {
              const columns = psql(
                `select column_name from information_schema.columns where table_schema='public' and table_name='${table}' order by ordinal_position`,
              );
              const names = columns.split('\n').filter(Boolean);
              const key = names.includes('key') ? 'key' : names.includes('id') ? 'id' : null;
              if (!key || !names.includes('value')) continue;
              const size = psql(
                `select pg_column_size(value) from ${table} where ${key} = '${sizingId}'`,
              );
              probes.push({ table, key, size });
            }
            return probes;
          } catch (error) {
            return [{ error: String(error.message ?? error) }];
          }
        })(),
        extrapolation720Rounds: {
          taskRuns: Math.round(((sizingEnded.taskRunList ?? []).length * 720) / 60),
          serializedExecutionBytes: Math.round(
            (Buffer.byteLength(serialized) * 720) / 60,
          ),
        },
      };

      const validation = await api('POST', '/api/v1/main/flows', {
        yaml: await flowSource('s3-30-day.yaml'),
      });
      const pluginProbes = [];
      for (const path of [
        '/api/v1/plugins/io.kestra.plugin.core.flow.LoopUntil',
        '/api/v1/plugin/io.kestra.plugin.core.flow.LoopUntil',
        '/api/v1/plugins',
      ]) {
        const probe = await api('GET', path);
        pluginProbes.push({
          path,
          status: probe.status,
          body:
            path === '/api/v1/plugins' && Array.isArray(probe.body)
              ? { pluginCount: probe.body.length }
              : probe.body,
        });
      }
      s3.maximums = {
        thirtyDayFlowUploadStatus: validation.status,
        thirtyDayFlow: validation.body
          ? {
              id: validation.body.id,
              revision: validation.body.revision,
              tasks: validation.body.tasks,
            }
          : null,
        pluginProbes,
        settings: [
          {
            setting: 'LoopUntil.checkFrequency.maxDuration',
            default: 'unset (no maximum unless set)',
          },
          {
            setting: 'LoopUntil.checkFrequency.maxIterations',
            default: 'unset (no maximum unless set)',
          },
          {
            setting: 'LoopUntil.checkFrequency.interval',
            default: 'PT1S',
          },
          {
            setting: 'LoopUntil.failOnMaxReached',
            default: 'false',
          },
          {
            setting: 'Pause.pauseDuration',
            default: 'unset (the pause waits for a manual resume)',
          },
          {
            setting: 'Task.timeout',
            default: 'unset (no task timeout)',
          },
          {
            setting: 'kestra.server.termination-grace-period',
            default: '5m (shutdown only)',
          },
        ],
      };
      result.s3 = s3;
    }

    if (question === 's3sizing') {
      await uploadFlow('s3-sizing.yaml');
      await reset();
      await control({ batches: 5, failBatch: null, holdMs: 0, pollDoneAt: 1000000 });
      const sizingId = await startFlow('s3_sizing');
      const sizingEnded = await waitForState(sizingId, 'SUCCESS', 300000);
      const sizingCalls = (await records()).filter(
        (record) =>
          record.body?.executionId === sizingId && record.body?.step === 'poll',
      );
      const flattenRuns = (runs) =>
        (runs ?? []).flatMap((run) => [run, ...flattenRuns(run.taskRunList)]);
      const allRuns = flattenRuns(sizingEnded.taskRunList);
      const loopRun = allRuns.find((run) => run.taskId === 'pollLoop');
      result.s3sizing = {
        command: 'node deployment/kestra/spikes/job-execution/run-spike.mjs s3sizing',
        executionId: sizingId,
        state: sizingEnded.state.current,
        pollCalls: sizingCalls.length,
        rounds: sizingCalls.map((record) => record.body?.round),
        topLevelRuns: (sizingEnded.taskRunList ?? []).length,
        allRuns: allRuns.length,
        pollRuns: allRuns.filter((run) => run.taskId === 'poll').length,
        loopRuns: allRuns.filter((run) => run.taskId === 'pollLoop').length,
        loopIteration: loopRun?.iteration ?? null,
        loopHistoryEntries: loopRun?.state?.histories?.length ?? null,
        nestedRunsUnderLoop: (loopRun?.taskRunList ?? []).length,
        serializedExecutionBytes: Buffer.byteLength(JSON.stringify(sizingEnded)),
        storedRowBytes: (() => {
          try {
            return psql(
              `select pg_column_size(value) from executions where key = '${sizingId}'`,
            );
          } catch (error) {
            return String(error.message ?? error);
          }
        })(),
        maxIterations: 60,
        interval: 'PT1S',
      };
    }

    if (question === 's4schedule') {
      await uploadFlow('s1-job.yaml');
      await uploadFlow('s4-schedule.yaml');
      const scheduleStart = Date.now();
      await waitFor(
        async () => (await listExecutions('s4_schedule')).length >= 1,
        'One schedule execution',
        240,
      );
      const scheduled = (await listExecutions('s4_schedule'))[0];
      let parent = await execution(scheduled.id);
      let children = [];
      const childStart = Date.now();
      await waitFor(
        async () => {
          parent = await execution(scheduled.id);
          const items = await listExecutions('s1_job');
          children = (
            await Promise.all(
              items.map((item) => execution(item.id).catch(() => null)),
            )
          ).filter((detail) => detail?.inputs?.jobId === 's4-scheduled-job');
          return children.length >= 1;
        },
        'The Subflow child execution',
        360,
      );
      result.s4schedule = {
        command:
          'node deployment/kestra/spikes/job-execution/run-spike.mjs s4schedule',
        startedAt: iso(scheduleStart),
        timezone: 'America/New_York',
        cron: '*/1 * * * *',
        parent: {
          id: parent.id,
          state: parent.state.current,
          scheduleDate: parent.scheduleDate ?? null,
          trigger: parent.trigger ?? null,
          inputs: parent.inputs ?? null,
          history: history(parent),
          taskRuns: parent.taskRunList ?? null,
        },
        childWaitMs: Date.now() - childStart,
        children: children.map((detail) => ({
          id: detail.id,
          state: detail.state.current,
          inputs: detail.inputs ?? null,
          history: history(detail),
        })),
      };
    }

    if (question === 's4') {
      const s4 = {
        command: 'node deployment/kestra/spikes/job-execution/run-spike.mjs s4',
        schedule: {},
        apiDeploy: {},
        missed: {},
        mechanisms: {},
      };

      await uploadFlow('s1-job.yaml');
      await uploadFlow('s4-schedule.yaml');
      const scheduleStart = Date.now();
      await waitFor(
        async () => (await listExecutions('s4_schedule')).length >= 1,
        'One schedule execution',
        240,
      );
      const scheduleExecutions = await listExecutions('s4_schedule');
      const scheduleRuns = [];
      for (const item of scheduleExecutions) {
        const detail = await execution(item.id);
        scheduleRuns.push({
          id: detail.id,
          state: detail.state.current,
          scheduleDate: detail.scheduleDate ?? null,
          trigger: detail.trigger ?? null,
          inputs: detail.inputs ?? null,
          history: history(detail),
        });
      }
      const jobRuns = (
        await Promise.all(
          (await listExecutions('s1_job')).map((item) =>
            execution(item.id).catch(() => null),
          ),
        )
      ).filter((detail) => detail?.inputs?.jobId === 's4-scheduled-job');
      s4.schedule = {
        startedAt: iso(scheduleStart),
        timezone: 'America/New_York',
        cron: '*/1 * * * *',
        executions: scheduleRuns,
        startedJobExecutions: jobRuns.length,
      };

      const uuid = randomUUID();
      const apiSource = (await flowSource('s4-api.yaml')).replace(
        'id: s4_api',
        `id: ${uuid}`,
      );
      const addStarted = Date.now();
      const added = await uploadSource(apiSource, 'Add the scheduled flow');
      const addMs = Date.now() - addStarted;
      const firstWaitStart = Date.now();
      await waitFor(
        async () => (await listExecutions(uuid)).length >= 1,
        'The first API-deployed schedule execution',
        240,
      );
      const firstWaitMs = Date.now() - firstWaitStart;
      const firstExecutions = await listExecutions(uuid);
      const perJobUpdateSource = apiSource.replace(
        'timezone: America/New_York',
        'timezone: America/Chicago',
      );
      const perJobUpdateStart = Date.now();
      const perJobUpdate = await updateSource(
        'campus.spike',
        uuid,
        perJobUpdateSource,
        'Update the per-job flow',
      );
      const perJobUpdateMs = Date.now() - perJobUpdateStart;
      const disableStarted = Date.now();
      const removeResponse = await deleteFlow('campus.spike', uuid, 'Remove the scheduled flow');
      const removeMs = Date.now() - disableStarted;
      const removeAt = Date.now();
      await delay(75000);
      const afterRemoveDetails = await Promise.all(
        (await listExecutions(uuid)).map((item) =>
          execution(item.id).catch(() => null),
        ),
      );
      const executionsAfterRemove = afterRemoveDetails.filter(
        (detail) =>
          detail &&
          Date.parse(history(detail)[0]?.date ?? 0) >= removeAt,
      );

      const secondSource = (await flowSource('s4-api.yaml')).replace(
        'id: s4_api',
        `id: ${uuid}`,
      );
      const secondAdd = await uploadSource(secondSource, 'Re-add the scheduled flow');
      await waitFor(
        async () => (await listExecutions(uuid)).length >= 1,
        'The second API-deployed schedule execution',
        240,
      );
      const disableResult = await disableFlow('campus.spike', uuid, secondSource, 'Disable the scheduled flow');
      const disabledAt = Date.now();
      await delay(75000);
      const afterDisableDetails = await Promise.all(
        (await listExecutions(uuid)).map((item) =>
          execution(item.id).catch(() => null),
        ),
      );
      const executionsAfterDisable = afterDisableDetails.filter(
        (detail) =>
          detail &&
          Date.parse(history(detail)[0]?.date ?? 0) >= disabledAt,
      );
      await deleteFlow('campus.spike', uuid, 'Remove the disabled scheduled flow').catch(
        () => undefined,
      );
      s4.apiDeploy = {
        jobIdUuid: uuid,
        flowIdRule: '^[a-zA-Z0-9][a-zA-Z0-9._-]*$, length 1..100',
        add: { status: added ? 200 : null, revision: added?.revision ?? null, ms: addMs },
        firstExecution: firstExecutions.map((item) => ({
          id: item.id,
          scheduleDate: item.scheduleDate ?? null,
          history: history(item),
        })),
        firstExecutionWaitMs: firstWaitMs,
        update: {
          status: perJobUpdate ? 200 : null,
          revision: perJobUpdate?.revision ?? null,
          ms: perJobUpdateMs,
        },
        remove: { status: removeResponse.status, ms: removeMs },
        executionsAfterRemove: executionsAfterRemove.length,
        disableMethod: disableResult.method,
        disableStatus: disableResult.response?.status ?? null,
        executionsAfterDisable: executionsAfterDisable.length,
        secondAddRevision: secondAdd?.revision ?? null,
      };

      const missedFlows = [
        ['s4_missed_all', 'ALL'],
        ['s4_missed_last', 'LAST'],
        ['s4_missed_none', 'NONE'],
        ['s4_missed_default', 'default'],
      ];
      for (const [flowId] of missedFlows) {
        await uploadFlow(`${flowId.replaceAll('_', '-')}.yaml`);
      }
      await delay(5000);
      const missedStop = await restart('stop');
      await delay(190000);
      const missedStart = await startKestra();
      const missStartedAt = Date.parse(missedStart.startedAt);
      await delay(60000);
      const missedResult = {};
      for (const [flowId, label] of missedFlows) {
        const items = await listExecutions(flowId);
        const details = await Promise.all(
          items.map((item) => execution(item.id).catch(() => null)),
        );
        const recovered = details.filter(
          (detail) =>
            detail &&
            Date.parse(history(detail)[0]?.date ?? 0) >= missStartedAt,
        );
        missedResult[label] = {
          count: details.length,
          recoveredCount: recovered.length,
          executions: (recovered.length ? recovered : details).map((detail) => ({
            id: detail.id,
            scheduleDate: detail.scheduleDate ?? null,
            created: history(detail)[0]?.date ?? null,
            afterRestart: Date.parse(history(detail)[0]?.date ?? 0) >= missStartedAt,
            history: history(detail),
            trigger: detail.trigger ?? null,
          })),
        };
      }
      s4.missed = {
        ...missedStop,
        ...missedStart,
        downtimeMs: missStartedAt - Date.parse(missedStop.stoppedAt),
        cases: missedResult,
      };

      const perTypeA = `id: s4_per_type
namespace: campus.spike
triggers:
  - id: first
    type: io.kestra.plugin.core.trigger.Schedule
    cron: '*/1 * * * *'
    timezone: America/New_York
  - id: second
    type: io.kestra.plugin.core.trigger.Schedule
    cron: '*/2 * * * *'
    timezone: America/New_York
tasks:
  - id: mark
    type: io.kestra.plugin.core.http.Request
    uri: '{{ envs.cc_worker_base_url }}/missed'
    method: POST
    contentType: application/json
    body: |
      {{ {"executionId": execution.id, "step": "per-type"} | json }}
`;
      const perTypeAddStart = Date.now();
      const perTypeAdded = await uploadSource(perTypeA, 'Add the per-type flow');
      const perTypeAddMs = Date.now() - perTypeAddStart;
      const perTypeUpdated = perTypeA
        .replace("cron: '*/2 * * * *'", "cron: '*/3 * * * *'")
        .replace('id: s4_per_type', 'id: s4_per_type');
      const perTypeUpdateStart = Date.now();
      const perTypeUpdate = await updateSource(
        'campus.spike',
        's4_per_type',
        perTypeUpdated,
        'Update one trigger of the per-type flow',
      );
      const perTypeUpdateMs = Date.now() - perTypeUpdateStart;
      const perTypeGet = await api('GET', '/api/v1/main/flows/campus.spike/s4_per_type');
      await deleteFlow('campus.spike', 's4_per_type', 'Remove the per-type flow').catch(
        () => undefined,
      );
      s4.mechanisms = {
        perJob: {
          addMs,
          updateMs: perJobUpdateMs,
          removeMs,
          addRevision: added?.revision ?? null,
          updateRevision: perJobUpdate?.revision ?? null,
          removeRevision: null,
        },
        perType: {
          addMs: perTypeAddMs,
          updateMs: perTypeUpdateMs,
          addRevision: perTypeAdded?.revision ?? null,
          updateRevision: perTypeUpdate?.revision ?? null,
          triggerCountAfterUpdate: (perTypeGet.body?.triggers ?? []).length,
          revisionAfterUpdate: perTypeGet.body?.revision ?? null,
        },
        apiTimer:
          'Not run. An API timer moves scheduling into a business service and is not Kestra orchestration only.',
      };
      result.s4 = s4;
    }

    await writeResult(result);
  } catch (error) {
    await captureFailure(error);
    throw error;
  } finally {
    await stop();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});