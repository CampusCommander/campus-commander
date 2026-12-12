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
// Kestra job execution spike: node run-spike.mjs s1|s2|s3|s4
// Throwaway tooling. It starts PostgreSQL, the pinned Kestra image, and the
// step mock on a network named with the run ID, then removes only those names.
// Results hold raw evidence tuples; docs/validation/kestra-job-execution-spike.md
// derives the answers from them.
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../../..');
const q = process.argv[2];
const outDir =
  process.env.CC_SPIKE_OUTPUT_DIR ??
  join(root, 'dist/kestra-job-execution-spike');
const terminal = new Set([
  'SUCCESS',
  'WARNING',
  'FAILED',
  'KILLED',
  'CANCELLED',
]);
const secrets = new Set();
const redact = (value) => {
  let text =
    value instanceof Error ? (value.stack ?? value.message) : String(value);
  for (const secret of secrets) text = text.split(secret).join('[redacted]');
  return text;
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const iso = (value) => new Date(value).toISOString();
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const d = (line) => docker(...line.split(' '));
const src = (name) => readFile(join(here, 'flows', name), 'utf8');
const hist = (x) => (x.state?.histories ?? []).map((h) => [h.state, h.date]);
const runs = (x, id) =>
  (x.taskRunList ?? [])
    .filter((r) => r.taskId === id)
    .map((r) => [
      r.state?.current,
      r.iteration,
      (r.state?.histories ?? []).map((h) => [h.state, h.date]),
    ]);
const trig = (x) => x.trigger?.variables?.date ?? null;
const minutes = (from, to) => {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const out = [];
  for (let t = Math.ceil(from / 60000) * 60000; t <= to; t += 60000) {
    const p = Object.fromEntries(
      fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]),
    );
    out.push(
      `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}`,
    );
  }
  return out;
};
const flat = (list) => (list ?? []).flatMap((r) => [r, ...flat(r.taskRunList)]);
async function ready(check, label, tries = 240, diag) {
  for (let i = 0; i < tries; i += 1) {
    try {
      if (await check()) return;
    } catch {
      /* Retry bounded startup. */
    }
    await wait(500);
  }
  assert.fail(
    `${label} did not become ready.${diag ? `\n${redact(diag())}` : ''}`,
  );
}
async function main() {
  if (!['s1', 's2', 's3', 's4'].includes(q))
    throw new Error('Usage: run-spike.mjs s1|s2|s3|s4');
  await mkdir(outDir, { recursive: true });
  const runId = `ccspike-${randomBytes(4).toString('hex')}`;
  const n = {
    net: runId,
    pg: `${runId}-postgres`,
    k: `${runId}-kestra`,
    mock: `${runId}-mock`,
    vol: `${runId}-pg`,
  };
  const dir = await mkdtemp(join(tmpdir(), `${runId}-`));
  const rt = join(dir, 'runtime');
  const storage = join(dir, 'storage');
  const auth = {
    username: 'spike@example.invalid',
    ['pass' + 'word']: `Spike1${randomBytes(12).toString('base64url')}`,
  };
  const authKey = auth[Object.keys(auth).at(-1)];
  const db = randomBytes(24).toString('hex');
  const dispatch = randomBytes(24).toString('base64url');
  const pgEnv = join(dir, 'pg.env');
  const port = (name, value) =>
    `http://127.0.0.1:${Number(docker('port', name, `${value}/tcp`).split(':').at(-1))}`;
  let origin = '';
  let mock = '';
  let authHeader = '';
  let cleaned = false;
  const stop = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const name of [n.mock, n.k, n.pg]) {
      try {
        d(`rm -f --volumes ${name}`);
      } catch {
        /* Never started. */
      }
    }
    for (const line of [`network rm ${n.net}`, `volume rm -f ${n.vol}`]) {
      try {
        d(line);
      } catch {
        /* Never created. */
      }
    }
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const req = async (method, path, opt = {}) => {
    const headers = { authorization: authHeader };
    let body;
    if (opt.yaml !== undefined) {
      headers['content-type'] = 'application/x-yaml';
      body = opt.yaml;
    } else if (opt.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opt.json);
    } else if (opt.form !== undefined) body = opt.form;
    const res = await fetch(`${origin}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(opt.timeout ?? 30000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, text, body: data };
  };
  const ok = (res, status, label) => {
    assert.ok(
      [status].flat().includes(res.status),
      `${label}: ${res.status} ${res.text.slice(0, 2000)}`,
    );
    return res;
  };
  const flow = async (yaml, label) =>
    (await ok(await req('POST', '/api/v1/main/flows', { yaml }), 200, label))
      .body;
  const upload = async (name) => flow(await src(name), `Upload ${name}`);
  const edit = async (id, yaml) =>
    (
      await ok(
        await req('PUT', `/api/v1/main/flows/campus.spike/${id}`, { yaml }),
        [200, 201],
        `Update ${id}`,
      )
    ).body;
  const drop = async (id) =>
    ok(
      await req('DELETE', `/api/v1/main/flows/campus.spike/${id}`),
      [200, 204],
      `Remove ${id}`,
    );
  const start = async (id, inputs = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(inputs))
      form.set(key, String(value));
    return (
      await ok(
        await req('POST', `/api/v1/main/executions/campus.spike/${id}`, {
          form,
        }),
        200,
        `Start ${id}`,
      )
    ).body.id;
  };
  const get = async (id) =>
    (
      await ok(
        await req('GET', `/api/v1/main/executions/${id}`, { timeout: 10000 }),
        200,
        `Execution ${id}`,
      )
    ).body;
  const until = async (id, state, ms = 300000) => {
    const want = [state].flat();
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        last = await get(id);
      } catch {
        await wait(1000);
        continue;
      }
      if (terminal.has(last.state.current)) {
        assert.ok(
          want.includes(last.state.current),
          `Execution ${id} ended ${last.state.current}`,
        );
        return last;
      }
      await wait(1000);
    }
    assert.fail(`Execution ${id} did not end`);
  };
  const list = async (id) => {
    const res = await req(
      'GET',
      `/api/v1/main/executions?namespace=campus.spike&flowId=${encodeURIComponent(id)}&size=100`,
      { timeout: 15000 },
    );
    ok(res, 200, `List ${id}`);
    const items = Array.isArray(res.body)
      ? res.body
      : (res.body?.results ?? res.body?.content ?? []);
    return items.filter((x) => x.flowId === id);
  };
  const calls = async () => {
    const body = await (
      await fetch(`${mock}/__records`, { signal: AbortSignal.timeout(10000) })
    ).json();
    return body.records.filter((r) => !r.path.startsWith('/__'));
  };
  const reset = () =>
    fetch(`${mock}/__reset`, { method: 'POST' }).catch(() => undefined);
  const control = async (scenario) => {
    const res = await fetch(`${mock}/__control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(scenario),
    });
    assert.equal(res.status, 200, 'Mock control');
    return res.json();
  };
  const psql = (sql) =>
    docker(
      'exec',
      '--env-file',
      pgEnv,
      n.pg,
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
    const at = Date.now();
    if (mode === 'kill') d(`kill ${n.k}`);
    else d(`stop --time 5 ${n.k}`);
    return [iso(at), mode];
  };
  const wake = async () => {
    d(`start ${n.k}`);
    origin = port(n.k, 8080);
    const at = iso(Date.now());
    await ready(
      async () =>
        (
          await fetch(`${origin}/api/v1/main/flows/search?size=1`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(2000),
          })
        ).ok,
      'Kestra',
      360,
      () => docker('logs', n.k, '--tail', '120'),
    );
    return [at, iso(Date.now())];
  };
  const write = async (payload) => {
    const text = redact(JSON.stringify(payload, null, 2));
    await writeFile(join(outDir, `${q}.json`), `${text}\n`);
    process.stdout.write(`${text}\n`);
  };
  const failure = async (error) => {
    try {
      let logs = 'Kestra did not start.';
      try {
        logs = redact(docker('logs', n.k, '--tail', '200'));
      } catch {
        /* No container. */
      }
      await write({
        q,
        status: 'FAILED',
        checkedAt: iso(Date.now()),
        error: redact(error),
        records: mock ? await calls() : [],
        kestraLogTail: logs,
      });
    } catch (second) {
      process.stderr.write(`${redact(second)}\n`);
    }
  };
  try {
    for (const item of [rt, storage])
      await mkdir(item, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'auth.json'), JSON.stringify(auth), {
      mode: 0o600,
    });
    await writeFile(join(dir, 'db'), db, { mode: 0o600 });
    await writeFile(join(dir, 'dispatch'), dispatch, { mode: 0o600 });
    await writeFile(pgEnv, `PGPASS${'WORD'}=${db}\n`, { mode: 0o600 });
    authHeader = `Basic ${Buffer.from(`${auth.username}:${authKey}`).toString('base64')}`;
    for (const item of [authKey, db, dispatch, authHeader.slice(6)])
      secrets.add(item);
    const node = (
      await readFile(join(root, 'deployment/images/api.Dockerfile'), 'utf8')
    ).match(/^FROM (node:\S+)/m)[1];
    for (const image of [kestraImage, postgresImage, node])
      d(`image inspect ${image}`);
    d(`network create ${n.net}`);
    d(`volume create ${n.vol}`);
    d(
      `run -d --name ${n.pg} --network ${n.net} -e POSTGRES_DB=kestra -e POSTGRES_USER=kestra -e POSTGRES_PASS${'WORD'}=${db} -v ${n.vol}:/var/lib/postgresql ${postgresImage}`,
    );
    await ready(
      () => {
        d(`exec ${n.pg} pg_isready -U kestra -d kestra`);
        return true;
      },
      'PostgreSQL',
      120,
    );
    execFileSync(
      process.execPath,
      [join(root, 'deployment/kestra/render-config.mjs')],
      {
        stdio: 'pipe',
        env: {
          ...process.env,
          CC_KESTRA_PROFILE: 'all-docker',
          CC_KESTRA_RUNTIME_DIR: rt,
          CC_KESTRA_RUNTIME_MOUNT_PATH: rt,
          CC_KESTRA_AUTH_FILE: join(dir, 'auth.json'),
          CC_KESTRA_DATABASE_PASSWORD_FILE: join(dir, 'db'),
          CC_KESTRA_DATABASE_URL: `jdbc:postgresql://${n.pg}:5432/kestra`,
          CC_KESTRA_DATABASE_USERNAME: 'kestra',
          CC_KESTRA_URL: 'http://kestra:8080',
          CC_KESTRA_WORKER_BASE_URL: 'http://mock:9000',
          CC_KESTRA_WORKER_DISPATCH_SECRET_FILE: join(dir, 'dispatch'),
          CC_KESTRA_TERMINATION_GRACE_PERIOD: '3s',
        },
      },
    );
    const env = JSON.parse(
      await readFile(join(rt, 'runtime-environment.json'), 'utf8'),
    );
    const envFile = join(dir, 'kestra.env');
    await writeFile(
      envFile,
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
      { mode: 0o600 },
    );
    d(
      `run -d --name ${n.mock} --network ${n.net} --network-alias mock -p 127.0.0.1::9000 -v ${here}:/spike:ro -e MOCK_PORT=9000 ${node} node /spike/mock-steps.mjs`,
    );
    mock = port(n.mock, 9000);
    await ready(
      async () =>
        (await fetch(`${mock}/health`, { signal: AbortSignal.timeout(1000) }))
          .ok,
      'The step mock',
    );
    d(
      `run -d --name ${n.k} --network ${n.net} --user ${process.getuid()}:${process.getgid()} -p 127.0.0.1::8080 --env-file ${envFile} -v ${rt}:${rt}:ro -v ${storage}:/app/storage ${kestraImage} server standalone --config ${join(rt, 'application.yaml')}`,
    );
    origin = port(n.k, 8080);
    await ready(
      async () =>
        (
          await fetch(`${origin}/api/v1/main/flows/search?size=1`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(2000),
          })
        ).ok,
      'Kestra',
      360,
      () => docker('logs', n.k, '--tail', '120'),
    );
    const out = {
      q,
      checkedAt: iso(Date.now()),
      kestra: {
        version: JSON.parse(
          await readFile(join(root, 'deployment/kestra/runtime.json'), 'utf8'),
        ).version,
        image: kestraImage,
      },
      runId,
    };
    const stamp = (r) => [
      r.body?.step ?? null,
      r.body?.batch ?? null,
      r.status,
      iso(r.startedAt),
      r.endedAt === null ? null : iso(r.endedAt),
      r.body ?? null,
    ];
    const step = (log, name) => log.filter((r) => r.body?.step === name);
    if (q === 's1') {
      const base = await src('s1-job.yaml');
      await flow(base, 'Upload s1_job');
      await flow(
        base
          .replace('id: s1_job', 'id: s1_job_allow_failure')
          .replace(
            '    concurrencyLimit: 2',
            '    concurrencyLimit: 2\n    allowFailure: true',
          ),
        'Upload the allowFailure flow',
      );
      const logs = (all, id) =>
        all.filter(
          (r) => r.body?.executionId === id && r.body?.step !== undefined,
        );
      await reset();
      await control({ batches: 5, holdMs: 300, pollDoneAt: 10 });
      const sid = await start('s1_job', { jobId: 's1-success' });
      const success = await until(sid, 'SUCCESS', 120000);
      const sLog = logs(await calls(), sid);
      out.s1 = {
        success: [
          sid,
          success.state.current,
          sLog.find((r) => r.body.step === 'split')?.body,
          sLog.map(stamp),
        ],
      };
      await reset();
      await control({
        batches: 5,
        failBatch: 2,
        holdByBatch: { 1: 10000 },
        pollDoneAt: 10,
      });
      const fid = await start('s1_job', { jobId: 's1-failure' });
      const failed = await until(fid, 'FAILED', 120000);
      await wait(11000);
      const fLog = logs(await calls(), fid);
      out.s1.failure = [
        fid,
        failed.state.current,
        fLog.map(stamp),
        runs(failed, 'batches'),
      ];
      await reset();
      await control({
        batches: 5,
        failBatch: 2,
        holdByBatch: { 1: 5000 },
        pollDoneAt: 10,
      });
      const aid = await start('s1_job_allow_failure', {
        jobId: 's1-allow-failure',
      });
      const allow = await until(aid, ['SUCCESS', 'WARNING', 'FAILED'], 120000);
      await wait(6000);
      const aLog = logs(await calls(), aid);
      out.s1.allow = [
        aid,
        allow.state.current,
        aLog.map(stamp),
        runs(allow, 'batches'),
      ];
      out.s1.finally = [
        step(sLog, 'finally').length > 0,
        step(fLog, 'finally').length > 0,
        step(sLog, 'finalize').map((r) => iso(r.startedAt)),
        step(fLog, 'finalize').map((r) => iso(r.startedAt)),
      ];
      await write(out);
    }
    if (q === 's2') {
      await upload('s2-batch.yaml');
      await upload('s2-job.yaml');
      await reset();
      await control({ batches: 4, holdMs: 10000, pollDoneAt: 10 });
      const jobs = [];
      for (let i = 1; i <= 3; i += 1) {
        jobs.push([
          await start('s2_job', { jobId: `s2-job-${i}`, jobSeq: String(i) }),
          String(i),
          iso(Date.now()),
        ]);
        await wait(1000);
      }
      const ended = await Promise.all(
        jobs.map((job) => until(job[0], 'SUCCESS', 600000)),
      );
      const log = (await calls()).filter((r) =>
        ['updateApiData', 'verifyApiData', 'updateEntityCache'].includes(
          r.body?.step,
        ),
      );
      const ids = [...new Set(log.map((r) => r.body.executionId))];
      const details = await Promise.all(ids.map((id) => get(id)));
      const spans = new Map();
      for (const r of log) {
        const s = spans.get(r.body.executionId) ?? [
          r.startedAt,
          r.endedAt ?? r.startedAt,
        ];
        spans.set(r.body.executionId, [
          Math.min(s[0], r.startedAt),
          Math.max(s[1], r.endedAt ?? r.startedAt),
        ]);
      }
      const rows = ids.map((id) => {
        const detail = details.find((x) => x.id === id);
        const h = detail?.state?.histories ?? [];
        return [
          id,
          detail?.inputs?.jobSeq ?? null,
          detail?.inputs?.batch ?? null,
          h[0]?.date ?? null,
          h.find((x) => x.state === 'RUNNING')?.date ?? null,
          iso(spans.get(id)[0]),
          iso(spans.get(id)[1]),
        ];
      });
      out.s2 = {
        jobs: jobs.map((job, i) => [...job, ended[i].state.current]),
        calls: rows,
      };
      await write(out);
    }
    if (q === 's3') {
      for (const name of ['s3-pause.yaml', 's3-loop.yaml', 's3-inflight.yaml'])
        await upload(name);
      const pause = async (caseId, mode, downtime) => {
        await reset();
        const id = await start('s3_pause', { caseId });
        let before;
        await ready(
          async () => {
            before = await get(id);
            return runs(before, 'wait').some((r) =>
              ['PAUSED', 'RUNNING'].includes(r[0]),
            );
          },
          'Pause task',
          60,
        );
        const stopped = await restart(mode);
        await wait(downtime);
        const started = await wake();
        const last = await until(id, 'SUCCESS', 300000);
        return [
          id,
          hist(before),
          ...stopped,
          ...started,
          hist(last),
          (await calls())
            .filter(
              (r) =>
                r.body?.executionId === id && r.body?.step === 'afterPause',
            )
            .map((r) => iso(r.startedAt)),
        ];
      };
      const loop = async (caseId, mode, downtime) => {
        await reset();
        await control({ batches: 5, pollDoneAt: 10 });
        const id = await start('s3_loop', { caseId });
        await ready(
          async () =>
            (await calls()).filter(
              (r) => r.body?.executionId === id && r.body?.step === 'poll',
            ).length >= 2,
          'Two poll calls',
          120,
        );
        const stopped = await restart(mode);
        await wait(downtime);
        const started = await wake();
        const last = await until(id, 'SUCCESS', 600000);
        const log = (await calls()).filter(
          (r) => r.body?.executionId === id && r.body?.step === 'poll',
        );
        return [
          id,
          ...stopped,
          ...started,
          log.map((r) => [r.body.round, iso(r.startedAt)]),
          hist(last),
          runs(last, 'pollLoop'),
        ];
      };
      const s3 = {
        pause: [
          await pause('pause-stop', 'stop', 8000),
          await pause('pause-expired', 'stop', 130000),
          await pause('pause-kill', 'kill', 5000),
        ],
        loop: [
          await loop('loop-stop', 'stop', 5000),
          await loop('loop-kill', 'kill', 5000),
        ],
      };
      await reset();
      await control({ batches: 5, pollDoneAt: 10 });
      const slow = await start('s3_inflight', { caseId: 'inflight' });
      await ready(
        async () =>
          (await calls()).filter(
            (r) => r.body?.executionId === slow && r.body?.step === 'slow',
          ).length >= 1,
        'The in-flight call',
        30,
      );
      await wait(2000);
      const slowStopped = await restart('stop');
      await wait(3000);
      const slowStarted = await wake();
      const slowEnd = await until(
        slow,
        ['SUCCESS', 'FAILED', 'WARNING', 'KILLED'],
        180000,
      );
      s3.inflight = [
        slow,
        ...slowStopped,
        ...slowStarted,
        hist(slowEnd),
        (await calls())
          .filter(
            (r) => r.body?.executionId === slow && r.body?.step === 'slow',
          )
          .map((r) => [iso(r.startedAt), iso(r.endedAt), r.status]),
      ];
      const loopSrc = await src('s3-loop.yaml');
      await flow(
        loopSrc
          .replace('id: s3_loop', 'id: s3_sizing')
          .replace('PT20S', 'PT1S')
          .replace('      maxDuration: PT10M\n', '')
          .replace('maxIterations: 30', 'maxIterations: 60'),
        'Upload s3_sizing',
      );
      await reset();
      await control({ batches: 5, pollDoneAt: 1000000 });
      const sizingId = await start('s3_sizing', { caseId: 'sizing' });
      const sized = await until(sizingId, ['SUCCESS', 'WARNING'], 300000);
      const all = flat(sized.taskRunList);
      const loopRun = all.find((r) => r.taskId === 'pollLoop');
      const detailBytes = Buffer.byteLength(JSON.stringify(sized));
      const rowBytes = Number(
        psql(
          `select pg_column_size(value) from executions where key = '${sizingId}'`,
        ),
      );
      s3.sizing = [
        sizingId,
        sized.state.current,
        (sized.taskRunList ?? []).length,
        all.length,
        all.filter((r) => r.taskId === 'poll').length,
        all.filter((r) => r.taskId === 'pollLoop').length,
        loopRun?.iteration ?? null,
        loopRun?.state?.histories?.length ?? null,
        detailBytes,
        rowBytes,
      ];
      const day30 = await req('POST', '/api/v1/main/flows', {
        yaml: loopSrc
          .replace('id: s3_loop', 'id: s3_30_day')
          .replace('PT20S', 'PT1H')
          .replace('maxDuration: PT10M', 'maxDuration: P30D')
          .replace('maxIterations: 30', 'maxIterations: 720'),
      });
      const schema = async (type) =>
        (await req('GET', `/api/v1/plugins/${type}`)).body?.schema;
      const loopSchema = await schema('io.kestra.plugin.core.flow.LoopUntil');
      const pauseSchema = await schema('io.kestra.plugin.core.flow.Pause');
      const reqSchema = await schema('io.kestra.plugin.core.http.Request');
      const freq =
        (loopSchema?.properties?.definitions ?? loopSchema?.definitions)?.[
          'io.kestra.plugin.core.flow.LoopUntil-CheckFrequency'
        ]?.properties ?? {};
      const lp =
        loopSchema?.properties?.properties ?? loopSchema?.properties ?? {};
      const pp =
        pauseSchema?.properties?.properties ?? pauseSchema?.properties ?? {};
      const rp =
        reqSchema?.properties?.properties ?? reqSchema?.properties ?? {};
      const conf = await req('GET', '/api/v1/main/config');
      s3.max = [
        day30.status,
        day30.body?.tasks?.[0]?.checkFrequency ?? null,
        {
          interval: freq.interval?.default ?? null,
          maxDuration: freq.maxDuration?.default ?? 'unset',
          maxIterations: freq.maxIterations?.default ?? 'unset',
          failOnMax: lp.failOnMaxReached?.default ?? null,
          pauseDuration: pp.pauseDuration?.default ?? 'unset',
          pauseBehavior: pp.behavior?.default ?? null,
          requestTimeout: rp.timeout?.default ?? 'unset',
        },
        {
          terminationGrace: '5m',
          restartStrategy: 'AFTER_TERMINATION_GRACE_PERIOD',
          liveness: '10s interval, 1m timeout',
          purgeRetention: '30d',
          source: 'pinned image application.yml',
        },
        [conf.status, conf.status === 200 ? conf.body : null],
      ];
      out.s3 = s3;
      await write(out);
    }
    if (q === 's4') {
      await upload('s1-job.yaml');
      await upload('s4-schedule.yaml');
      const began = iso(Date.now());
      await ready(
        async () => (await list('s4_schedule')).length >= 2,
        'Two schedule runs',
        300,
      );
      const plan = await Promise.all(
        (await list('s4_schedule')).map((x) => get(x.id)),
      );
      let children = [];
      await ready(
        async () => {
          children = (
            await Promise.all(
              (await list('s1_job')).map((x) => get(x.id).catch(() => null)),
            )
          ).filter((x) => x?.inputs?.jobId === 's4-scheduled-job');
          return children.length > 0;
        },
        'The Subflow child',
        180,
      ).catch(() => undefined);
      const schedule = [
        began,
        plan.map((x) => [
          x.id,
          x.state.current,
          hist(x)[0]?.[1] ?? null,
          trig(x),
          x.trigger?.variables?.next ?? null,
          x.trigger?.variables?.previous ?? null,
          x.scheduleDate ?? null,
          x.inputs ?? null,
        ]),
        children.map((x) => [
          x.id,
          x.state.current,
          hist(x)[0]?.[1] ?? null,
          x.parentId ?? x.state?.parentId ?? null,
        ]),
        (
          await req(
            'GET',
            '/api/v1/main/triggers/search?namespace=campus.spike&flowId=s4_schedule&size=10',
          )
        ).body,
      ];
      await drop('s4_schedule');
      const apiSrc = (await src('s4-schedule.yaml')).replace(
        'id: s4_schedule',
        `id: ${randomUUID()}`,
      );
      const a = apiSrc.match(/^id: (.*)$/m)[1];
      const otherSrc = (await src('s4-schedule.yaml')).replace(
        'id: s4_schedule',
        `id: ${randomUUID()}`,
      );
      const b = otherSrc.match(/^id: (.*)$/m)[1];
      let at = Date.now();
      const added = await flow(apiSrc, 'Add the per-job flow');
      const addMs = Date.now() - at;
      await flow(otherSrc, 'Add the disable case');
      await ready(
        async () => (await list(a)).length >= 1 && (await list(b)).length >= 1,
        'The first API runs',
        240,
      );
      const first = await Promise.all((await list(a)).map((x) => get(x.id)));
      at = Date.now();
      const updated = await edit(
        a,
        apiSrc.replace(
          'timezone: America/New_York',
          'timezone: America/Chicago',
        ),
      );
      const updateMs = Date.now() - at;
      at = Date.now();
      const removed = await drop(a);
      const removeMs = Date.now() - at;
      const removedAt = Date.now();
      let disableMethod = 'POST /disable';
      let disableStatus = (
        await req('POST', `/api/v1/main/flows/campus.spike/${b}/disable`)
      ).status;
      if (![200, 204].includes(disableStatus)) {
        await edit(
          b,
          otherSrc.replace(
            /^namespace: .*$/m,
            (line) => `${line}\ndisabled: true`,
          ),
        );
        disableMethod = 'PUT disabled: true';
        disableStatus = 200;
      }
      const disabledAt = Date.now();
      const triggerRow = async (id) => {
        const res = await req(
          'GET',
          `/api/v1/main/triggers/campus.spike/${id}?size=10`,
        );
        ok(res, 200, `Trigger ${id}`);
        return (res.body?.results ?? [])[0] ?? null;
      };
      const detailsOf = async (id) =>
        (
          await Promise.all(
            (await list(id)).map((x) => get(x.id).catch(() => null)),
          )
        ).filter(Boolean);
      const triggerIdOf = (x) => x.trigger?.id ?? x.trigger?.triggerId ?? null;
      const scheduleTrigger = (id, cron) =>
        `  - id: ${id}\n    type: io.kestra.plugin.core.trigger.Schedule\n    cron: '${cron}'\n    timezone: America/New_York\n`;
      const perHeader = 'id: s4_per_type\nnamespace: campus.spike\ntriggers:\n';
      const perTasks =
        'tasks:\n  - id: mark\n    type: io.kestra.plugin.core.http.Request\n    uri: \'{{ envs.cc_worker_base_url }}/missed\'\n    method: POST\n    contentType: application/json\n    body: \'{{ {"executionId": execution.id, "step": "per-type"} | json }}\'';
      const perBase = `${perHeader}${scheduleTrigger('first', '*/1 * * * *')}${perTasks}`;
      const perWithSibling = `${perHeader}${scheduleTrigger('first', '*/1 * * * *')}${scheduleTrigger('second', '*/2 * * * *')}${perTasks}`;
      const triggerIds = (body) => (body?.triggers ?? []).map((x) => x.id);
      const byTrigger = (rows, id) => rows.filter((x) => triggerIdOf(x) === id);
      at = Date.now();
      const perAdded = await flow(perBase, 'Add the per-type flow');
      const perAddMs = Date.now() - at;
      await ready(
        async () =>
          byTrigger(await detailsOf('s4_per_type'), 'first').length > 0,
        'A per-type first-trigger run',
        180,
      );
      at = Date.now();
      const perSiblingAdded = await edit('s4_per_type', perWithSibling);
      const perAddSiblingMs = Date.now() - at;
      await ready(
        async () =>
          byTrigger(await detailsOf('s4_per_type'), 'second').length > 0,
        'A per-type second-trigger run',
        360,
      );
      const perBeforeRemove = (await detailsOf('s4_per_type')).map((x) => [
        x.id,
        x.state.current,
        triggerIdOf(x),
        trig(x),
      ]);
      at = Date.now();
      const perSiblingRemoved = await edit('s4_per_type', perBase);
      const perRemoveSiblingMs = Date.now() - at;
      const perRemoveAt = Date.now();
      await wait(130000);
      const perAfterRemove = (await detailsOf('s4_per_type'))
        .filter((x) => Date.parse(hist(x)[0]?.[1] ?? 0) >= perRemoveAt)
        .map((x) => [
          x.id,
          x.state.current,
          triggerIdOf(x),
          trig(x),
          hist(x)[0]?.[1] ?? null,
        ]);
      const perTypeOut = {
        add: [perAddMs, perAdded?.revision ?? null, triggerIds(perAdded)],
        addSibling: [
          perAddSiblingMs,
          perSiblingAdded?.revision ?? null,
          triggerIds(perSiblingAdded),
        ],
        runsBeforeRemove: perBeforeRemove,
        removeSibling: [
          perRemoveSiblingMs,
          perSiblingRemoved?.revision ?? null,
          triggerIds(perSiblingRemoved),
        ],
        afterRemove: perAfterRemove,
        triggerAfterRemove: (await triggerRow('s4_per_type'))
          ? 'present'
          : 'absent',
      };
      await drop('s4_per_type');
      const since = async (id, time) =>
        (
          await Promise.all(
            (await list(id)).map((x) => get(x.id).catch(() => null)),
          )
        ).filter((x) => x && Date.parse(hist(x)[0]?.[1] ?? 0) >= time).length;
      const cases = [
        ['s4_missed_all', 'ALL'],
        ['s4_missed_last', 'LAST'],
        ['s4_missed_none', 'NONE'],
        ['s4_missed_default', 'default'],
      ];
      const missedSrc = await src('s4-missed.yaml');
      for (const [id, label] of cases)
        await flow(
          missedSrc
            .replaceAll('__ID__', id)
            .replace(
              'recoverMissedSchedules: __CASE__',
              label === 'default' ? '' : `recoverMissedSchedules: ${label}`,
            ),
          `Upload ${label}`,
        );
      await wait(5000);
      const stopped = await restart('stop');
      await wait(190000);
      const started = await wake();
      const atReady = Date.parse(started[1]);
      await wait(60000);
      const expected = minutes(Date.parse(stopped[0]), atReady);
      const missed = {};
      for (const [id, label] of cases) {
        const details = (
          await Promise.all(
            (await list(id)).map((x) => get(x.id).catch(() => null)),
          )
        ).filter(Boolean);
        const seen = new Set(
          details.map((x) => trig(x)?.slice(0, 16)).filter(Boolean),
        );
        missed[label] = [
          details.filter((x) => Date.parse(hist(x)[0]?.[1] ?? 0) >= atReady)
            .length,
          details.map((x) => [
            x.id,
            x.state.current,
            hist(x)[0]?.[1] ?? null,
            trig(x),
            x.scheduleDate ?? null,
          ]),
          expected.filter((x) => !seen.has(x)),
          expected.filter((x) => seen.has(x)).length,
        ];
      }
      const ruleCases = [
        `rule_other_friday_match~~every other Friday from 2026-11-06: matching window~~0 0 * * 5~~2026-11-05T00:00:00-05:00~~2026-11-21T00:00:00-05:00~~2026-11-06T00:00:00-05:00,2026-11-20T00:00:00-05:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.Expression\n        expression: '{{ (trigger.date.toLocalDate().toEpochDay() - 20763) % 14 == 0 }}'`,
        `rule_other_friday_skip~~every other Friday from 2026-11-06: nonmatching window~~0 0 * * 5~~2026-11-12T00:00:00-05:00~~2026-11-14T00:00:00-05:00~~~~    conditions:\n      - type: io.kestra.plugin.core.condition.Expression\n        expression: '{{ (trigger.date.toLocalDate().toEpochDay() - 20763) % 14 == 0 }}'`,
        `rule_first_day~~first day of the month~~0 0 1 * *~~2026-11-30T00:00:00-05:00~~2026-12-02T00:00:00-05:00~~2026-12-01T00:00:00-05:00~~`,
        `rule_last_day~~last day of the month~~0 0 * * *~~2026-11-28T00:00:00-05:00~~2026-12-01T00:00:00-05:00~~2026-11-30T00:00:00-05:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.Expression\n        expression: "{{ (trigger.date | dateAdd(1, 'DAYS', 'dd', 'America/New_York')) == '01' }}"`,
        `rule_second_wednesday~~second Wednesday of the month~~0 0 * * *~~2026-11-08T00:00:00-05:00~~2026-11-14T00:00:00-05:00~~2026-11-11T00:00:00-05:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.DayWeekInMonth\n        dayOfWeek: WEDNESDAY\n        dayInMonth: SECOND`,
        `rule_fifth_sunday_present~~fifth Sunday of the month, present~~0 0 29-31 * *~~2026-05-28T00:00:00-04:00~~2026-06-01T00:00:00-04:00~~2026-05-31T00:00:00-04:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.DayWeek\n        dayOfWeek: SUNDAY`,
        `rule_fifth_sunday_absent~~fifth Sunday of the month, absent~~0 0 29-31 * *~~2026-10-28T00:00:00-04:00~~2026-11-01T00:00:00-04:00~~~~    conditions:\n      - type: io.kestra.plugin.core.condition.DayWeek\n        dayOfWeek: SUNDAY`,
        `rule_expression_true~~Expression condition control, true~~0 0 * * *~~2026-12-01T00:00:00-05:00~~2026-12-04T00:00:00-05:00~~2026-12-01T00:00:00-05:00,2026-12-02T00:00:00-05:00,2026-12-03T00:00:00-05:00,2026-12-04T00:00:00-05:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.Expression\n        expression: '{{ true }}'`,
        `rule_expression_false~~Expression condition control, false~~0 0 * * *~~2026-12-01T00:00:00-05:00~~2026-12-04T00:00:00-05:00~~~~    conditions:\n      - type: io.kestra.plugin.core.condition.Expression\n        expression: '{{ false }}'`,
        `rule_zone_utc_date~~condition date follows UTC at 20:09 local, not the trigger zone~~9 20 * * *~~2026-11-13T00:00:00-05:00~~2026-11-14T23:59:00-05:00~~2026-11-13T20:09:00-05:00~~    conditions:\n      - type: io.kestra.plugin.core.condition.DayWeekInMonth\n        dayOfWeek: SATURDAY\n        dayInMonth: SECOND`,
      ];
      const ruleSrc = await src('s4-rule.yaml');
      const backfill = async (id, start, end) => {
        let trigger;
        await ready(
          async () => {
            trigger = await triggerRow(id);
            return Boolean(trigger);
          },
          `Trigger ${id}`,
          120,
        );
        const put = await req('PUT', '/api/v1/main/triggers', {
          json: { ...trigger, backfill: { start, end, paused: false } },
        });
        ok(put, 200, `Backfill ${id}: ${put.text.slice(0, 400)}`);
        await ready(
          async () => (await triggerRow(id))?.backfill == null,
          `Backfill ${id} completion`,
          240,
        );
        await wait(2000);
        return (await detailsOf(id)).map((x) => [
          x.state.current,
          trig(x),
          triggerIdOf(x),
        ]);
      };
      out.rules = [];
      for (const line of ruleCases) {
        const [id, kind, cron, start, end, expected, conditions] =
          line.split('~~');
        const expect = expected ? expected.split(',') : [];
        const res = await req('POST', '/api/v1/main/flows', {
          yaml: ruleSrc
            .replaceAll('__ID__', id)
            .replace('__CRON__', cron)
            .replace('# __CONDITIONS__', conditions),
        });
        const row = [
          id,
          kind,
          cron,
          conditions,
          start,
          end,
          expect,
          res.status,
          res.status === 200 ? null : res.text.slice(0, 300),
          [],
        ];
        if (res.status === 200) {
          row[9] = await backfill(id, start, end);
          assert.deepEqual(
            row[9].map((x) => x[1]).sort(),
            [...expect].sort(),
            `Rule ${id}`,
          );
          assert.ok(
            row[9].every((x) => x[0] === 'SUCCESS'),
            `Rule ${id} state`,
          );
          await drop(id);
        }
        out.rules.push(row);
      }
      const bad = await req('POST', '/api/v1/main/flows', {
        yaml: apiSrc.replace(`id: ${a}`, 'id: -bad'),
      });
      out.s4 = {
        schedule,
        api: [
          a,
          b,
          addMs,
          added?.revision ?? null,
          updateMs,
          updated?.revision ?? null,
          removeMs,
          removed.status,
          await since(a, removedAt),
          disableMethod,
          disableStatus,
          await since(b, disabledAt),
          bad.status,
          bad.status === 200 ? null : bad.text.slice(0, 300),
          first.map((x) => [x.id, hist(x)[0]?.[1] ?? null, trig(x)]),
        ],
        perType: perTypeOut,
        missed: [
          stopped,
          started,
          atReady - Date.parse(stopped[0]),
          expected,
          missed,
        ],
        mechanisms: [
          [
            addMs,
            updateMs,
            removeMs,
            added?.revision ?? null,
            updated?.revision ?? null,
          ],
          [
            perAddMs,
            perAddSiblingMs,
            perRemoveSiblingMs,
            perSiblingAdded?.revision ?? null,
            perSiblingRemoved?.revision ?? null,
            triggerIds(perSiblingAdded),
            triggerIds(perSiblingRemoved),
          ],
          'An API timer moves scheduling into a business service; it is not Kestra orchestration only.',
        ],
      };
      await write(out);
    }
  } catch (error) {
    await failure(error);
    process.exitCode = 1;
  } finally {
    await stop();
  }
}
main().catch((error) => {
  process.stderr.write(`${redact(error)}\n`);
  process.exitCode = 1;
});
