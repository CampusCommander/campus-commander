import http from 'node:http';
import { appendFileSync } from 'node:fs';

/**
 * Records every dispatch request that Kestra sends. The harness reads the log
 * after each execution. The script runs inside its own container on the
 * harness network, so the Kestra HTTP task can reach it by service name.
 *
 * Two routes answer for the job execution pattern of slice 5:
 *  - `POST /dispatch/job-step` answers the step frame of slice 4. A control call
 *    sets the scenario of each job before its start, so one case can ask for five
 *    batches, an empty job, a retried call, or a failing batch.
 *  - `POST /control` sets that scenario. It answers 200 and records nothing.
 * Every other path answers 200 `{}`, which keeps the older flow tests unchanged.
 *
 * The bearer token is compared with the value of the container environment and
 * only the boolean answer reaches the log. The token is never written.
 */
const logPath = process.env.STUB_LOG;
const token = process.env.STUB_DISPATCH_TOKEN;

const record = (entry) => {
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

/** The scenario of each job: batches, steps, and the calls that fail or retry. */
const scenarios = new Map();
const scenarioOf = (jobId) =>
  scenarios.get(jobId) ?? {
    batches: 1,
    steps: ['updateApiData'],
    itemsPerBatch: 2,
    delay: 120,
    head: [],
    tail: [],
    pollStep: undefined,
    pollRounds: 0,
    waitSeconds: 1,
  };

/** How many times each (job, batch, step) call has arrived, so a scenario can name the first. */
const calls = new Map();

/** The execution ID of each begin call, answered again to a repeated begin. */
const executions = new Map();
const numbers = new Map();

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** One answer of the step frame, with the scenario of its job. */
async function answerJobStep(body) {
  if (body === null || typeof body !== 'object')
    return { status: 400, answer: { reason: 'invalid-request' } };
  const scenario = scenarioOf(body.jobId);
  const stepDelay =
    scenario.delays?.[`${body.batch}:${body.step}`] ??
    scenario.delays?.[body.step] ??
    scenario.delay ??
    120;
  await delay(stepDelay);
  if (body.step === 'scheduleClaim')
    return { status: 200, answer: scenario.claim ?? { run: true } };
  if (body.step === 'begin') {
    if (!executions.has(body.jobId)) {
      executions.set(
        body.jobId,
        `execution-${String(executions.size + 1).padStart(3, '0')}`,
      );
      numbers.set(body.jobId, 1);
    }
    return {
      status: 200,
      answer: {
        executionId: executions.get(body.jobId),
        number: numbers.get(body.jobId),
        // The steps before `split` (eng-lead ruling 2). The default holds none.
        head: scenario.head ?? [],
        // The single steps before `split` (slice 9a ruling 3). The flow runs this list.
        before: scenario.before ?? [],
      },
    };
  }
  if (body.step === 'split' && scenario.splitStatus !== undefined)
    // A lost `split` leaves the job without a batch and without the name of its poll step.
    return {
      status: scenario.splitStatus,
      answer: { reason: 'worker-unavailable' },
    };
  if (body.step === 'split')
    return {
      status: 200,
      answer: {
        batches: Array.from({ length: scenario.batches }, (_, index) => index),
        steps: scenario.steps,
        // The steps after the last batch (eng-lead ruling 2). The default holds none.
        tail: scenario.tail ?? [],
        // The single steps after the last batch (slice 9a ruling 3).
        after: scenario.after ?? [],
        // Card 6b: a type with a poll step answers its name here, and the flow holds none.
        ...(scenario.pollStep === undefined
          ? {}
          : { pollStep: scenario.pollStep }),
      },
    };
  if (body.step === 'finalize') {
    if (scenario.finalizeStatus !== undefined)
      return {
        status: scenario.finalizeStatus,
        answer: { reason: 'worker-unavailable' },
      };
    return {
      status: 200,
      answer: {
        status: body.failed === true ? 'failed' : 'completed',
        successCount: scenario.itemsPerBatch * scenario.batches,
        // A poll case can answer terminal failures, as an expired command job does.
        failureCount: scenario.failureCount ?? 0,
        // A scenario that names the key answers the follow-up list of slice 7c1.
        ...(scenario.followUpJobIds === undefined
          ? {}
          : { followUpJobIds: scenario.followUpJobIds }),
      },
    };
  }
  // One poll round of the job flow (card 6b ruling 3). The scenario answers `done` after its
  // number of rounds, and the round and attempt of the body stay in the record.
  if (scenario.pollStep !== undefined && body.step === scenario.pollStep) {
    const key = `${body.jobId}|poll|${body.round}`;
    const arrived = (calls.get(key) ?? 0) + 1;
    calls.set(key, arrived);
    const retry =
      scenario.pollFailRound === body.round &&
      arrived <= (scenario.pollFailCalls ?? 1);
    if (retry)
      return {
        status: 503,
        answer: { reason: 'worker-unavailable' },
      };
    const done = body.round >= (scenario.pollRounds ?? 0);
    return {
      status: 200,
      // The last round answers no wait, as the frame does.
      answer: { done, waitSeconds: done ? 0 : (scenario.waitSeconds ?? 1) },
    };
  }
  // One batched step call.
  const fail = scenario.fail;
  const key = `${body.jobId}|${body.batch}|${body.step}`;
  const arrived = (calls.get(key) ?? 0) + 1;
  calls.set(key, arrived);
  if (
    fail &&
    fail.batch === body.batch &&
    fail.step === body.step &&
    arrived <= (fail.calls ?? 1)
  )
    return {
      status: fail.status ?? 503,
      answer:
        (fail.status ?? 503) === 409
          ? { error: 'step-busy' }
          : { reason: 'worker-unavailable' },
    };
  return {
    status: 200,
    answer: {
      outcome: 'succeeded',
      successCount: scenario.itemsPerBatch,
      failureCount: 0,
    },
  };
}

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', async () => {
    const startedAt = Date.now();
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    if (request.url === '/control' && request.method === 'POST') {
      scenarios.set(body.jobId, body.scenario ?? {});
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    const authorized =
      typeof token === 'string' &&
      token.length > 0 &&
      request.headers.authorization === `Bearer ${token}`;
    const step = request.url === '/dispatch/job-step';
    let status = 200;
    let answer = {};
    if (step) {
      const result = await answerJobStep(body);
      status = result.status;
      answer = result.answer;
    }
    record({
      path: request.url,
      method: request.method,
      body,
      authorized,
      attempt: body?.attempt ?? null,
      startedAt,
      endedAt: Date.now(),
      status,
      answer,
    });
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  });
});

server.listen(9000, '0.0.0.0', () => {
  process.stdout.write('stub-ready\n');
});
