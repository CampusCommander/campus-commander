import http from 'node:http';

/**
 * Step mock for the Kestra job execution spike. It records every call and holds
 * no Campus Commander logic.
 *
 * Control: POST /__control { batches, failBatch, holdMs, holdByBatch, pollDoneAt }
 *          POST /__reset, GET /__records, GET /health
 * Endpoints: /begin, /split, /updateApiData, /verifyApiData, /updateEntityCache,
 *            /finalize, /finallyProbe, /afterPause, /missed, /rule, /poll, /slow.
 *
 * /split answers a bare JSON array, so the flow can feed the body to ForEach
 * values without a transformation. No endpoint aggregates or filters data.
 */
const port = Number(process.env.MOCK_PORT ?? 9000);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let scenario = {
  batches: 5,
  failBatch: null,
  holdMs: 0,
  holdByBatch: {},
  pollDoneAt: 10,
};
let records = [];
let sequence = 0;
const polls = new Map();

const send = (response, status, value) => {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
};
const readBody = (request) =>
  new Promise((done) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      try {
        done(raw ? JSON.parse(raw) : null);
      } catch {
        done(null);
      }
    });
  });
const holdFor = (body) => {
  if (body?.batch !== undefined && body?.batch !== null) {
    const value = scenario.holdByBatch[String(body.batch)];
    if (value !== undefined) return Number(value);
  }
  if (body?.ms !== undefined && body?.ms !== null) return Number(body.ms);
  return Number(scenario.holdMs ?? 0);
};

http
  .createServer(async (request, response) => {
    const path = (request.url ?? '/').split('?')[0];
    const entry = {
      seq: (sequence += 1),
      path,
      startedAt: Date.now(),
      endedAt: null,
      status: null,
      body: null,
    };
    records.push(entry);
    if (path === '/health') {
      entry.status = 200;
      entry.endedAt = Date.now();
      return send(response, 200, { ok: true });
    }
    if (path === '/__records') {
      entry.status = 200;
      entry.endedAt = Date.now();
      return send(response, 200, { records });
    }
    if (path === '/__reset') {
      records = [];
      sequence = 0;
      polls.clear();
      entry.status = 200;
      entry.endedAt = Date.now();
      return send(response, 200, { ok: true });
    }
    const body = await readBody(request);
    entry.body = body;
    if (path === '/__control') {
      scenario = { ...scenario, ...(body ?? {}) };
      entry.status = 200;
      entry.endedAt = Date.now();
      return send(response, 200, scenario);
    }
    await wait(holdFor(body));
    let status = 200;
    let answer = { ok: true };
    if (path === '/split') {
      answer = Array.from(
        { length: Number(scenario.batches) },
        (_, index) => index,
      );
    } else if (
      path === '/updateApiData' &&
      scenario.failBatch !== null &&
      String(body?.batch) === String(scenario.failBatch)
    ) {
      status = 500;
      answer = { ok: false, error: 'forced failure' };
    } else if (path === '/poll') {
      const key = String(body?.executionId ?? 'unknown');
      const count = (polls.get(key) ?? 0) + 1;
      polls.set(key, count);
      answer = { done: count >= Number(scenario.pollDoneAt), call: count };
    } else if (
      ![
        '/begin',
        '/updateApiData',
        '/finalize',
        '/finallyProbe',
        '/afterPause',
        '/missed',
        '/rule',
        '/verifyApiData',
        '/updateEntityCache',
        '/slow',
      ].includes(path)
    ) {
      status = 404;
      answer = { ok: false, error: 'unknown path' };
    }
    entry.status = status;
    entry.answer = answer;
    entry.endedAt = Date.now();
    send(response, status, answer);
  })
  .listen(port, '0.0.0.0', () =>
    process.stdout.write(`mock-steps ready on ${port}\n`),
  );
