import http from 'node:http';

/**
 * Step mock for the Kestra job execution spike.
 * It records every call and holds no Campus Commander logic.
 *
 * Control:
 *   POST /__control  { batches, failBatch, holdMs, holdByBatch, pollDoneAt, slowMs }
 *   POST /__reset    clears the call log and the poll counters
 *   GET  /__records  returns the call log
 *   GET  /health     readiness
 *
 * Scenario endpoints used by the spike flows:
 *   POST /begin, /split, /updateApiData, /verifyApiData, /updateEntityCache,
 *        /finalize, /finallyProbe, /afterPause, /missed
 *   POST /poll       answers { done: call >= pollDoneAt }
 *   POST /slow       answers after holdMs or the requested ms
 *
 * split answers a bare JSON array, so the flow can feed the body to ForEach
 * values without a transformation. No endpoint aggregates or filters data.
 */
const port = Number(process.env.MOCK_PORT ?? 9000);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

let scenario = {
  batches: 5,
  failBatch: null,
  holdMs: 0,
  holdByBatch: {},
  pollDoneAt: 10,
  slowMs: 20000,
};
let records = [];
let sequence = 0;
const pollCounts = new Map();

const json = (response, status, value) => {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
};

const readBody = (request) =>
  new Promise((done) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        done(raw ? JSON.parse(raw) : null);
      } catch {
        done(null);
      }
    });
  });

const holdFor = (body) => {
  if (body && body.batch !== undefined && body.batch !== null) {
    const value = scenario.holdByBatch[String(body.batch)];
    if (value !== undefined) return Number(value);
  }
  if (body && body.ms !== undefined && body.ms !== null) return Number(body.ms);
  return Number(scenario.holdMs ?? 0);
};

const server = http.createServer(async (request, response) => {
  const path = (request.url ?? '/').split('?')[0];
  const startedAt = Date.now();
  const entry = {
    seq: (sequence += 1),
    path,
    method: request.method,
    startedAt,
    startedAtIso: new Date(startedAt).toISOString(),
    endedAt: null,
    endedAtIso: null,
    status: null,
    body: null,
  };
  records.push(entry);

  if (path === '/health') {
    entry.status = 200;
    entry.endedAt = Date.now();
    entry.endedAtIso = new Date(entry.endedAt).toISOString();
    json(response, 200, { ok: true });
    return;
  }
  if (path === '/__records') {
    entry.status = 200;
    entry.endedAt = Date.now();
    entry.endedAtIso = new Date(entry.endedAt).toISOString();
    json(response, 200, { records });
    return;
  }
  if (path === '/__reset') {
    records = [];
    sequence = 0;
    pollCounts.clear();
    entry.status = 200;
    entry.endedAt = Date.now();
    entry.endedAtIso = new Date(entry.endedAt).toISOString();
    json(response, 200, { ok: true });
    return;
  }

  const body = await readBody(request);
  entry.body = body;

  if (path === '/__control') {
    scenario = { ...scenario, ...(body ?? {}) };
    entry.status = 200;
    entry.endedAt = Date.now();
    entry.endedAtIso = new Date(entry.endedAt).toISOString();
    json(response, 200, scenario);
    return;
  }

  await delay(holdFor(body));
  let status = 200;
  let answer = { ok: true };

  if (path === '/split') {
    answer = Array.from({ length: Number(scenario.batches) }, (_, index) => index);
  } else if (path === '/updateApiData') {
    if (
      scenario.failBatch !== null &&
      String(body?.batch) === String(scenario.failBatch)
    ) {
      status = 500;
      answer = { ok: false, error: 'forced failure' };
    }
  } else if (path === '/poll') {
    const key = String(body?.executionId ?? 'unknown');
    const count = (pollCounts.get(key) ?? 0) + 1;
    pollCounts.set(key, count);
    answer = { done: count >= Number(scenario.pollDoneAt), call: count };
  } else if (path === '/begin') {
    answer = { accepted: true };
  } else if (
    path === '/finalize' ||
    path === '/finallyProbe' ||
    path === '/afterPause' ||
    path === '/missed' ||
    path === '/verifyApiData' ||
    path === '/updateEntityCache' ||
    path === '/slow'
  ) {
    answer = { ok: true };
  } else {
    status = 404;
    answer = { ok: false, error: 'unknown path' };
  }

  entry.status = status;
  entry.answer = answer;
  entry.endedAt = Date.now();
  entry.endedAtIso = new Date(entry.endedAt).toISOString();
  json(response, status, answer);
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`mock-steps ready on ${port}\n`);
});