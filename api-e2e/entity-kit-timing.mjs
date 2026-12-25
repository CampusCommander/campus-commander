import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * The EK-Q0 timing tool of design section 8 of
 * `docs/research/shared-entity-kit-technical-design.md`. It follows
 * `api-e2e/p3-page-benchmark.mjs`: warm-up rounds, `process.hrtime.bigint()`, and
 * the nearest-rank p95.
 *
 * The tool times the seven operations of both entity grids on the review stack of
 * `api-e2e/auth.test.mjs`. EK-Q0 runs it before the kit and EK-Q1 runs it after
 * the kit, so every request body and the channel event shape come from the
 * contracts of the commit under test. The tool copies no schema.
 */
export const WARMUPS = 10;
export const SAMPLES = 200;
export const PAGE_LIMIT = 100;
export const ROW_LIMIT = 500;
export const STREAM_LIMIT = 100;
export const STREAM_READERS = 20;
/** The most IDs of each half of one feed batch (S1 design section 5). */
export const FEED_LIMIT = 50;
export const OPERATIONS = [
  'grid-page-miss',
  'grid-page-hit',
  'row-reads',
  'selection-change',
  'selection-resolve',
  'stream-1',
  'stream-20',
];
export const ENTITIES = ['device', 'user'];
const PLURAL = { device: 'devices', user: 'users' };
const ID_FIELD = { device: 'deviceId', user: 'userId' };
const DEFAULT_OUTPUT = 'dist/client-review';
const STREAM_TIMEOUT_MS = 10_000;
const SYNC_TIMEOUT_SECONDS = Number(
  process.env.CC_MOCK_SYNC_TIMEOUT_SECONDS ?? 3600,
);

const round = (value) => Number(value.toFixed(2));

/** The nearest-rank p95, the median, the minimum, and the maximum of one set. */
export function summarize(samples) {
  assert.ok(samples.length > 0, 'A summary needs at least one sample.');
  const sorted = [...samples].sort((left, right) => left - right);
  // Design section 8: the p95 is sample 190 of 200 (nearest rank).
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  // The median of 200 samples is the mean of samples 100 and 101.
  const lower = Math.floor((sorted.length - 1) / 2);
  const upper = Math.ceil((sorted.length - 1) / 2);
  return {
    p95Ms: round(p95),
    medianMs: round((sorted[lower] + sorted[upper]) / 2),
    minMs: round(sorted[0]),
    maxMs: round(sorted.at(-1)),
  };
}

/**
 * The channel batch event in the shape that the schema of the commit under test
 * accepts. Card EK-E1 renames `deviceIds` to `ids`, so the tool offers the `ids`
 * shape first and the `deviceIds` shape second (design section 8, last
 * paragraph).
 */
export function eventShape(schema, { jobId, entityType, ids }) {
  const base = {
    type: 'entity-batch',
    jobId,
    entityType,
    batch: 0,
    batchCount: 1,
    removedIds: [],
  };
  for (const candidate of [
    { ...base, ids },
    { ...base, deviceIds: ids },
  ])
    if (schema.safeParse(candidate).success) return candidate;
  throw new Error(
    `entityEventSchema refused the ids and deviceIds shapes of ${entityType}.`,
  );
}

/**
 * The IDs of one stream frame. The channel names them `ids` after card EK-E1 and
 * `deviceIds` before it. The users feed names them `userIds` until EK-E1.
 */
export function frameIds(event) {
  for (const key of ['ids', 'deviceIds', 'userIds']) {
    const value = event?.[key];
    if (Array.isArray(value)) return value.map(String);
  }
  return null;
}

/**
 * The CPU model of the timing host with the clock-rate separator spelled out.
 * Intel Xeon hosts of the GitHub ubuntu-24.04 runner pool answer a model such
 * as `Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz`, and the record guard
 * refuses `@` as an email marker.
 */
export function cpuModelName(model) {
  return String(model)
    .replace(/\s*@\s*/g, ' at ')
    .trim();
}

/**
 * The record holds no customer ID, domain, email address, URL, cookie, token, or
 * path (card acceptance item 5). The guard names no value it refuses.
 */
export function cleanRecord(record, customer) {
  const text = JSON.stringify(record);
  if (text.includes(customer))
    throw new Error('The timing record names the customer.');
  if (/@|:\/\/|\/home\/|C0[0-9A-Za-z]{5,}/.test(text))
    throw new Error('The timing record holds a forbidden value.');
  return record;
}

/** The contracts of the commit under test, loaded as a harness file loads them. */
async function contractsOfTheCommit() {
  await import('../libs/application-contracts/test-register.mjs');
  const [cache, devices, users, exports, fleet, access] = await Promise.all([
    import('../libs/application-contracts/src/lib/entity-cache.ts'),
    import('../libs/application-contracts/src/lib/devices.ts'),
    import('../libs/application-contracts/src/lib/users.ts'),
    import('../libs/application-contracts/src/lib/device-export.ts'),
    import('../libs/application-contracts/src/lib/fleet-status.ts'),
    import('../libs/application-contracts/src/lib/access.ts'),
  ]);
  return {
    entityEventSchema: cache.entityEventSchema,
    entityEventsChannel: cache.entityEventsChannel,
    queryGenerationKey: cache.queryGenerationKey,
    deviceExportRequest: exports.deviceExportRequestSchema,
    deviceExportReceipt: exports.deviceExportReceiptSchema,
    orgUnits: {
      device: devices.deviceOrgUnitsSchema,
      user: users.userOrgUnitsSchema,
    },
    fleetStatus: {
      device: fleet.deviceFleetStatusSchema,
      user: fleet.userFleetStatusSchema,
    },
    access: {
      limits: access.ACCESS_LIMITS,
      me: access.accessMeSchema,
      roleList: access.accessRoleListSchema,
      createRole: access.createAccessRoleSchema,
      collectionList: access.accessCollectionListSchema,
      createCollection: access.createOrgUnitCollectionSchema,
      orgUnits: access.accessOrgUnitsSchema,
      assignmentPage: access.accessAssignmentPageSchema,
      createAssignment: access.createAccessAssignmentSchema,
    },
    device: {
      query: devices.deviceQuerySchema,
      byIds: devices.deviceByIdsSchema,
      selectionChange: devices.deviceSelectionChangeSchema,
      selectionResolve: devices.deviceSelectionResolveSchema,
    },
    user: {
      query: users.userQuerySchema,
      byIds: users.userByIdsSchema,
      selectionChange: users.userSelectionChangeSchema,
      selectionResolve: users.userSelectionResolveSchema,
    },
  };
}

/**
 * One HTTP frame parser over one open event stream. `refuseOutside` marks a scoped
 * reader: a batch frame that holds one ID outside `expected` latches a violation,
 * and no later matching frame can clear it (Scope 12, T2).
 */
function openEventStream({
  ca,
  publicOrigin,
  cookie,
  expected,
  refuseOutside,
}) {
  const state = {
    matched: { device: 0, user: 0 },
    violations: [],
    waiters: [],
    status: null,
    error: null,
  };
  const target = new URL(`${publicOrigin}/api/events`);
  const stream = https.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      ca,
      headers: { cookie, accept: 'text/event-stream' },
    },
    (response) => {
      state.status = response.statusCode;
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        for (;;) {
          const end = buffer.indexOf('\n\n');
          if (end < 0) break;
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (/^event: entity-batch$/m.test(block) === false) continue;
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (data === undefined) continue;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          const entityType = event?.entityType;
          if (entityType !== 'device' && entityType !== 'user') continue;
          const ids = frameIds(event);
          if (ids === null) continue;
          // One scoped frame with one outside ID refuses the whole run, even when a
          // matching frame follows it. The violation never counts as a match.
          if (refuseOutside === true) {
            const allowed = expected?.[entityType];
            if (
              !Array.isArray(allowed) ||
              ids.some((id) => !allowed.includes(id))
            ) {
              state.violations.push({ entityType, ids });
              for (const notify of [...state.waiters]) notify();
              continue;
            }
          }
          if (ids.length !== expected[entityType].length) continue;
          if (!ids.every((id, index) => id === expected[entityType][index]))
            continue;
          state.matched[entityType] += 1;
          for (const notify of [...state.waiters]) notify();
        }
      });
      response.on('error', (error) => {
        state.error = error;
      });
    },
  );
  stream.on('error', (error) => {
    state.error = error;
  });
  stream.end();
  state.stream = stream;
  return state;
}

/**
 * Open one `GET /api/events` and answer at the response status (S1 design
 * section 5). The caller stops its clock at the answer and closes the stream.
 * `transport.openStatus` replaces this call in the unit test.
 */
function openStatusStream({ ca, publicOrigin, cookie }) {
  const target = new URL(`${publicOrigin}/api/events`);
  let stream;
  return new Promise((resolve, reject) => {
    stream = https.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        ca,
        headers: { cookie, accept: 'text/event-stream' },
      },
      (response) => {
        // The open ends the measured span. The status is the whole answer.
        response.resume();
        resolve({
          status: response.statusCode,
          close: () => stream.destroy(),
        });
      },
    );
    stream.on('error', reject);
    stream.end();
  });
}

/** The error of a scoped reader that received one ID outside the open scope. */
function scopeViolationError(state) {
  const violation = state.violations?.[0];
  return new Error(
    `The scoped ${violation?.entityType ?? 'entity'} stream held an ID outside the scope.`,
  );
}

/** Resolve when the stream holds one more matching frame of the entity type. */
function waitForBatch(state, entityType, target, timeoutMs) {
  // A latched violation refuses the run before any later matching frame counts.
  if (state.violations?.length)
    return Promise.reject(scopeViolationError(state));
  if (state.matched[entityType] >= target) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      const index = state.waiters.indexOf(settle);
      if (index >= 0) state.waiters.splice(index, 1);
    };
    const settle = () => {
      if (state.violations?.length) {
        finish();
        reject(scopeViolationError(state));
        return;
      }
      if (state.matched[entityType] < target) return;
      finish();
      resolve();
    };
    const timer = setTimeout(() => {
      finish();
      reject(
        new Error(
          `The ${entityType} frame did not arrive within ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
    state.waiters.push(settle);
  });
}

/**
 * Time one publish to the matching frame at every reader of the group. The
 * caller opens the group before the timed rounds, so the readers stay outside
 * the measured span.
 */
export async function timeStreamSample({
  group,
  entity,
  event,
  publish,
  timeoutMs = STREAM_TIMEOUT_MS,
}) {
  const targets = group.map((state) => state.matched[entity] + 1);
  const waiting = group.map((state, index) =>
    waitForBatch(state, entity, targets[index], timeoutMs),
  );
  const everyFrame = Promise.all(waiting);
  everyFrame.catch(() => undefined);
  const started = process.hrtime.bigint();
  await publish(event, entity);
  await everyFrame;
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/**
 * Run the warm-up rounds and the samples of one stream operation, with the
 * entities alternating. `stream-1` opens exactly one reader and `stream-20`
 * exactly `STREAM_READERS`. The group opens before the first round and closes
 * after the last one, outside every timed span.
 *
 * `entities` names the entities of the round; it defaults to `ENTITIES`, so a
 * caller that times one entity alone keeps the warm-up and sample counts of
 * `WARMUPS` and `SAMPLES` for it.
 *
 * `openStream`, `closeStream`, `makeEvent`, and `publish` are injected so the
 * unit test runs this whole operation without a network or Redis.
 */
export async function timeStreamOperation({
  operation,
  openStream,
  closeStream,
  makeEvent,
  publish,
  entities = ENTITIES,
  entityOf = (index) => entities[index % entities.length],
  warmups = WARMUPS,
  samples = SAMPLES,
  timeoutMs = STREAM_TIMEOUT_MS,
  readers: readerCount,
}) {
  // S1 design section 5 and EC12 name their own session count. Without one, the
  // operation name decides it, so stream-1 opens one reader and stream-20 opens 20.
  const readers =
    readerCount !== undefined
      ? readerCount
      : operation === 'stream-1'
        ? 1
        : operation === 'stream-20'
          ? STREAM_READERS
          : null;
  assert.ok(readers !== null, `Unknown stream operation ${operation}.`);
  assert.ok(
    Number.isInteger(readers) && readers > 0,
    `The stream operation ${operation} opens at least one reader.`,
  );
  assert.ok(
    entities.length > 0,
    'A stream operation names at least one entity.',
  );
  const group = [];
  const taken = { device: [], user: [] };
  try {
    for (let index = 0; index < readers; index += 1)
      group.push(await openStream(index));
    const warmupRounds = warmups * entities.length;
    const sampleRounds = samples * entities.length;
    for (let index = 0; index < warmupRounds + sampleRounds; index += 1) {
      const entity = entityOf(index);
      const elapsed = await timeStreamSample({
        group,
        entity,
        event: makeEvent(entity),
        publish,
        timeoutMs,
      });
      if (index >= warmupRounds) taken[entity].push(elapsed);
    }
    // A violation that lands after its matching frame still refuses the run: the
    // latch is checked for every reader before the operation answers.
    for (const state of group) {
      if (state.violations?.length) throw scopeViolationError(state);
    }
    return taken;
  } finally {
    for (const state of group) closeStream(state);
  }
}

/**
 * Sign in as one review identity through the simulated provider, and set the session cookie and CSRF
 * token of the given session object (S1 design section 5). The passes call this outside every timed
 * span.
 */
async function signInReviewIdentity({
  request,
  ca,
  publicOrigin,
  identity,
  session,
}) {
  const start = await request(`${publicOrigin}/api/auth/login`, { ca });
  assert.equal(start.status, 303, start.text);
  const cookie = start.headers['set-cookie'][0].split(';')[0];
  const authorize = new URL(start.headers.location);
  authorize.searchParams.set('review_identity', identity);
  const granted = await request(authorize, { ca });
  assert.equal(granted.status, 303, granted.text);
  const finish = await request(new URL(granted.headers.location), {
    ca,
    cookie,
  });
  assert.equal(finish.status, 303, finish.text);
  const sessionCookie = finish.headers['set-cookie']
    ?.find((entry) => entry.startsWith('__Host-cc-session='))
    ?.split(';')[0];
  assert.ok(sessionCookie, 'The review sign-in returned no session.');
  const active = JSON.parse(
    (
      await request(`${publicOrigin}/api/auth/session`, {
        ca,
        cookie: sessionCookie,
      })
    ).text,
  );
  session.cookie = sessionCookie;
  session.csrfToken = active.csrfToken;
}

/**
 * Time the single grid page read of one signed-in identity (S1 design section 5).
 *
 * The pass signs in as `identity` through the simulated provider, runs no connection setup and no
 * sync, and times only `grid-page-miss` and `grid-page-hit` of both entities. A scoped person can
 * read fewer than `PAGE_LIMIT` rows, so the pass asserts no row count; it records the `matching`
 * count of each entity instead. `cleanRecord` applies.
 */
export async function measureGridPageTiming({
  request,
  ca,
  publicOrigin,
  identity,
  redis,
}) {
  const contracts = await contractsOfTheCommit();
  const session = { cookie: null, csrfToken: null };

  /** Sign in as the given review identity through the simulated provider. */
  const signIn = () =>
    signInReviewIdentity({ request, ca, publicOrigin, identity, session });
  const headers = () => ({
    origin: publicOrigin,
    'x-csrf-token': session.csrfToken,
  });
  const call = (path, options = {}) =>
    request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: { ...headers(), ...options.headers },
    });
  /** One call that repeats its sample after a 401 answer, outside the timed span. */
  const callWithSignIn = async (path, options) => {
    for (;;) {
      const answer = await call(path, options);
      if (answer.status !== 401) return answer;
      await signIn();
    }
  };

  await signIn();
  const syncAnswer = await callWithSignIn('/api/devices/sync');
  assert.equal(syncAnswer.status, 200, syncAnswer.text);
  const customer = JSON.parse(syncAnswer.text).sync.customerId;
  assert.equal(typeof customer, 'string');
  assert.ok(redis, 'A grid page miss needs the query generation key.');

  const queryBody = (entity) =>
    contracts[entity].query.parse({ limit: PAGE_LIMIT });
  const pageOf = async (entity) => {
    const answer = await callWithSignIn(`/api/${PLURAL[entity]}/query`, {
      method: 'POST',
      body: queryBody(entity),
    });
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text).page;
  };
  const matching = {};
  for (const entity of ENTITIES) {
    const page = await pageOf(entity);
    assert.equal(
      Number.isInteger(page.matching) && page.matching >= 0,
      true,
      `The ${PLURAL[entity]} matching count is an integer.`,
    );
    assert.ok(
      page.rows.length <= PAGE_LIMIT,
      `The ${PLURAL[entity]} page holds at most ${PAGE_LIMIT} rows.`,
    );
    matching[entity] = page.matching;
  }

  const timePage = async (entity) => {
    for (;;) {
      const started = process.hrtime.bigint();
      const answer = await call(`/api/${PLURAL[entity]}/query`, {
        method: 'POST',
        body: queryBody(entity),
      });
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (answer.status === 401) {
        await signIn();
        continue;
      }
      assert.equal(answer.status, 200, answer.text);
      const { page } = JSON.parse(answer.text);
      assert.equal(
        page.matching,
        matching[entity],
        `${PLURAL[entity]} matching`,
      );
      assert.ok(page.rows.length <= PAGE_LIMIT);
      return elapsed;
    }
  };

  const rows = [];
  for (const operation of ['grid-page-miss', 'grid-page-hit']) {
    if (operation === 'grid-page-hit')
      for (const entity of ENTITIES) await pageOf(entity);
    const taken = { device: [], user: [] };
    const warmupRounds = WARMUPS * ENTITIES.length;
    const sampleRounds = SAMPLES * ENTITIES.length;
    for (let index = 0; index < warmupRounds + sampleRounds; index++) {
      const entity = ENTITIES[index % ENTITIES.length];
      if (operation === 'grid-page-miss')
        await redis.incr(contracts.queryGenerationKey(entity, customer));
      const elapsed = await timePage(entity);
      if (index >= warmupRounds) taken[entity].push(elapsed);
    }
    for (const entity of ENTITIES) {
      assert.equal(taken[entity].length, SAMPLES);
      rows.push({
        operation,
        entity: PLURAL[entity],
        samples: taken[entity].length,
        warmups: WARMUPS,
        ...summarize(taken[entity]),
      });
    }
  }

  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      identity,
      entities: { devices: matching.device, users: matching.user },
      operations: rows,
    },
    customer,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `grid-page-timing-${identity}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}

/** The export pass sends three warm-ups and forty samples, so `summarize` reads sample 38 as p95. */
export const EXPORT_WARMUPS = 3;
export const EXPORT_SAMPLES = 40;

/**
 * Time the synchronous part of one export: `POST /api/devices/exports`, which answers the receipt
 * with its row and omitted counts (R5, S1 design section 5). The pass signs in as `identity` through
 * the simulated provider like `measureGridPageTiming`, selects every device of one new tab once
 * before the first warm-up, and times only the export request. A scoped person exports the devices
 * inside the read scope, so `expectedRows` names the grid `matching` count of the same identity and
 * every receipt must answer that count and no omitted device. `cleanRecord` applies.
 */
export async function measureExportTiming({
  request,
  ca,
  publicOrigin,
  identity,
  expectedRows,
}) {
  const contracts = await contractsOfTheCommit();
  const session = { cookie: null, csrfToken: null };

  /** Sign in as the given review identity through the simulated provider. */
  const signIn = () =>
    signInReviewIdentity({ request, ca, publicOrigin, identity, session });
  const headers = () => ({
    origin: publicOrigin,
    'x-csrf-token': session.csrfToken,
  });
  const call = (path, options = {}) =>
    request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: { ...headers(), ...options.headers },
    });
  /** One call that repeats its sample after a 401 answer, outside the timed span. */
  const callWithSignIn = async (path, options) => {
    for (;;) {
      const answer = await call(path, options);
      if (answer.status !== 401) return answer;
      await signIn();
    }
  };

  await signIn();
  const syncAnswer = await callWithSignIn('/api/devices/sync');
  assert.equal(syncAnswer.status, 200, syncAnswer.text);
  const customer = JSON.parse(syncAnswer.text).sync.customerId;
  assert.equal(typeof customer, 'string');

  // One new tab holds the selection of the whole grid, outside every timed span.
  const tabId = randomUUID();
  const selectionBody = contracts.device.selectionChange.parse({
    gridId: PLURAL.device,
    tabId,
    ops: [{ op: 'selectAll', predicates: [] }],
  });
  const selectionAnswer = await callWithSignIn('/api/devices/selection/ops', {
    method: 'POST',
    body: selectionBody,
  });
  assert.equal(selectionAnswer.status, 200, selectionAnswer.text);

  // The edit template of the grid sort names no column, so the request schema parses it.
  const exportBody = contracts.deviceExportRequest.parse({
    gridId: PLURAL.device,
    tabId,
    purpose: 'edit',
    format: 'csv',
    sort: { field: 'serialNumber', direction: 'asc' },
    columns: [],
  });
  const timeExport = async () => {
    for (;;) {
      const started = process.hrtime.bigint();
      const answer = await call('/api/devices/exports', {
        method: 'POST',
        body: exportBody,
      });
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (answer.status === 401) {
        await signIn();
        continue;
      }
      assert.equal(answer.status, 201, answer.text);
      const receipt = contracts.deviceExportReceipt.parse(
        JSON.parse(answer.text),
      );
      assert.equal(
        receipt.rows,
        expectedRows,
        `The export kept ${receipt.rows} rows, not ${expectedRows}.`,
      );
      assert.equal(
        receipt.omittedCount,
        0,
        `The export left out ${receipt.omittedCount} devices.`,
      );
      return elapsed;
    }
  };

  const taken = [];
  for (let index = 0; index < EXPORT_WARMUPS + EXPORT_SAMPLES; index += 1) {
    const elapsed = await timeExport();
    if (index >= EXPORT_WARMUPS) taken.push(elapsed);
  }
  assert.equal(taken.length, EXPORT_SAMPLES);

  const summary = summarize(taken);
  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      identity,
      rows: expectedRows,
      omittedCount: 0,
      warmups: EXPORT_WARMUPS,
      samples: taken.length,
      ...summary,
    },
    customer,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `export-timing-${identity}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}

/**
 * Time the feed open and one batch delivery of both entities for each review identity (S1
 * design section 5, R5, EC12).
 *
 * The first administrator page of each entity names the batch candidates. The scoped
 * identity's `by-ids` answer names the IDs inside its scope, and the rest of the page lies
 * outside. The batch interleaves up to `FEED_LIMIT` IDs of each half, inside first.
 *
 * `feed-open` times `GET /api/events` to its response status. `feed-event` opens one reader
 * and times one publish to the matching frame at `stream-1`. The administrator expects the
 * whole batch, and the scoped identity expects the inside IDs in batch order, so a frame that
 * holds an outside ID matches nothing and fails the pass. An entity without an inside ID or
 * without an outside ID is skipped and recorded with its counts. The device entity must run.
 *
 * `cleanRecord` applies, so the record holds no customer, email, URL, or path. `transport`
 * defaults to the real HTTPS calls, so the unit test runs the whole pass without a network.
 */
export async function measureFeedTiming({
  request,
  ca,
  publicOrigin,
  redis,
  customerId,
  identities,
  transport = {},
}) {
  const contracts = await contractsOfTheCommit();
  const openStatus = transport.openStatus ?? openStatusStream;
  const openReader = transport.openReader ?? openEventStream;
  const timeoutMs = transport.timeoutMs ?? STREAM_TIMEOUT_MS;
  assert.ok(
    Array.isArray(identities) && identities.length > 0,
    'The feed timing names at least one identity.',
  );
  const sessions = new Map();

  /** Sign in as the given review identity through the simulated provider. */
  const signIn = async (identity) => {
    const start = await request(`${publicOrigin}/api/auth/login`, { ca });
    assert.equal(start.status, 303, start.text);
    const cookie = start.headers['set-cookie'][0].split(';')[0];
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('review_identity', identity);
    const granted = await request(authorize, { ca });
    assert.equal(granted.status, 303, granted.text);
    const finish = await request(new URL(granted.headers.location), {
      ca,
      cookie,
    });
    assert.equal(finish.status, 303, finish.text);
    const sessionCookie = finish.headers['set-cookie']
      ?.find((entry) => entry.startsWith('__Host-cc-session='))
      ?.split(';')[0];
    assert.ok(sessionCookie, 'The review sign-in returned no session.');
    const active = JSON.parse(
      (
        await request(`${publicOrigin}/api/auth/session`, {
          ca,
          cookie: sessionCookie,
        })
      ).text,
    );
    assert.ok(
      Array.isArray(active.identity?.assetCoverage),
      'The session names no asset coverage.',
    );
    sessions.set(identity, {
      cookie: sessionCookie,
      csrfToken: active.csrfToken,
      coverage: active.identity.assetCoverage,
    });
  };
  const call = (identity, path, options = {}) => {
    const session = sessions.get(identity);
    return request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: {
        origin: publicOrigin,
        'x-csrf-token': session.csrfToken,
        ...options.headers,
      },
    });
  };
  /** One call that repeats its sample after a 401 answer, outside the timed span. */
  const callWithSignIn = async (identity, path, options) => {
    for (;;) {
      const answer = await call(identity, path, options);
      if (answer.status !== 401) return answer;
      await signIn(identity);
    }
  };

  for (const identity of identities) await signIn(identity);

  // The scoped identity is the one whose coverage holds a scoped entry. It names the inside
  // IDs of each batch (S1 design section 5).
  const scopedIdentity = identities.find((identity) =>
    sessions
      .get(identity)
      .coverage.some((entry) => entry.coverage === 'scoped'),
  );
  assert.ok(
    scopedIdentity,
    'No identity of the feed timing holds a scoped coverage.',
  );

  // The first administrator page names the batch candidates.
  const pageIds = {};
  for (const entity of ENTITIES) {
    const answer = await callWithSignIn(
      'administrator',
      `/api/${PLURAL[entity]}/query`,
      {
        method: 'POST',
        body: contracts[entity].query.parse({ limit: ROW_LIMIT }),
      },
    );
    assert.equal(answer.status, 200, answer.text);
    const { page } = JSON.parse(answer.text);
    pageIds[entity] = page.rows.map((row) => String(row[ID_FIELD[entity]]));
  }
  // The scoped by-ids answer names the inside IDs, and the rest of the page lies outside.
  const batches = {};
  for (const entity of ENTITIES) {
    const answer = await callWithSignIn(
      scopedIdentity,
      `/api/${PLURAL[entity]}/by-ids`,
      {
        method: 'POST',
        body: contracts[entity].byIds.parse(
          entity === 'device'
            ? { deviceIds: pageIds[entity] }
            : { userIds: pageIds[entity] },
        ),
      },
    );
    assert.equal(answer.status, 200, answer.text);
    const { rows } = JSON.parse(answer.text);
    const answered = new Set(rows.map((row) => String(row[ID_FIELD[entity]])));
    const inside = pageIds[entity]
      .filter((id) => answered.has(id))
      .slice(0, FEED_LIMIT);
    const outside = pageIds[entity]
      .filter((id) => !answered.has(id))
      .slice(0, FEED_LIMIT);
    // Interleave the two halves, inside first, so the inside IDs keep their batch order.
    const ids = [];
    for (
      let index = 0;
      index < Math.max(inside.length, outside.length);
      index++
    ) {
      if (index < inside.length) ids.push(inside[index]);
      if (index < outside.length) ids.push(outside[index]);
    }
    batches[entity] = {
      inside,
      outside,
      ids,
      counts: {
        page: pageIds[entity].length,
        inside: inside.length,
        outside: outside.length,
      },
    };
  }
  assert.ok(
    batches.device.inside.length && batches.device.outside.length,
    'The device batch needs one inside ID and one outside ID for the feed timing.',
  );

  const channel = contracts.entityEventsChannel(customerId);
  const publish = (event) => redis.publish(channel, JSON.stringify(event));
  const records = [];

  for (const identity of identities) {
    const session = sessions.get(identity);
    const skipped = {};
    for (const entity of ENTITIES)
      if (!batches[entity].inside.length || !batches[entity].outside.length)
        skipped[entity] = true;
    const timed = ENTITIES.filter((entity) => !skipped[entity]);
    assert.ok(timed.length > 0, `The ${identity} feed timing times no entity.`);
    // The administrator receives the whole batch. The scoped identity receives the inside IDs.
    const expected = {};
    for (const entity of ENTITIES)
      expected[entity] =
        identity === scopedIdentity
          ? batches[entity].inside
          : batches[entity].ids;

    const rows = [];
    // The feed open: one `GET /api/events` timed to its response status.
    const opened = { device: [], user: [] };
    const warmupRounds = WARMUPS * timed.length;
    const sampleRounds = SAMPLES * timed.length;
    for (let index = 0; index < warmupRounds + sampleRounds; index++) {
      const entity = timed[index % timed.length];
      const started = process.hrtime.bigint();
      const answer = await openStatus({
        ca,
        publicOrigin,
        cookie: session.cookie,
      });
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      answer.close();
      assert.equal(answer.status, 200, 'The event stream did not open.');
      if (index >= warmupRounds) opened[entity].push(elapsed);
    }
    for (const entity of timed) {
      assert.equal(opened[entity].length, SAMPLES);
      rows.push({
        operation: 'feed-open',
        entity: PLURAL[entity],
        samples: opened[entity].length,
        warmups: WARMUPS,
        ...summarize(opened[entity]),
      });
    }

    // The batch delivery: one reader, one publish, and the matching frame.
    const wanted = {};
    for (const entity of ENTITIES) wanted[entity] = expected[entity];
    const openReady = async () => {
      const state = openReader({
        ca,
        publicOrigin,
        cookie: session.cookie,
        expected: wanted,
        // Only the scoped identity answers a scope violation. The administrator
        // expects the whole batch, so an unexpected ID there is not a leak.
        refuseOutside: identity === scopedIdentity,
      });
      try {
        const deadline = Date.now() + 30_000;
        while (state.status === null) {
          assert.ok(
            Date.now() < deadline,
            'An open event stream did not answer within 30 s.',
          );
          await delay(50);
        }
        assert.equal(state.status, 200);
        return state;
      } catch (error) {
        state.stream.destroy();
        throw error;
      }
    };
    const taken = await timeStreamOperation({
      operation: 'stream-1',
      openStream: openReady,
      closeStream: (state) => state.stream.destroy(),
      makeEvent: (entity) =>
        eventShape(contracts.entityEventSchema, {
          jobId: randomUUID(),
          entityType: entity,
          ids: batches[entity].ids,
        }),
      publish,
      entities: timed,
      timeoutMs,
    });
    for (const entity of timed) {
      assert.equal(taken[entity].length, SAMPLES);
      rows.push({
        operation: 'feed-event',
        entity: PLURAL[entity],
        samples: taken[entity].length,
        warmups: WARMUPS,
        inside: batches[entity].inside.length,
        outside: batches[entity].outside.length,
        ...summarize(taken[entity]),
      });
    }

    const record = cleanRecord(
      {
        commit: execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
        date: new Date().toISOString(),
        nodeVersion: process.version,
        cpuModel: cpuModelName(os.cpus()[0].model),
        cpuCount: os.cpus().length,
        identity,
        scopedIdentity,
        entities: {
          devices: {
            ...batches.device.counts,
            skipped: skipped.device === true,
          },
          users: {
            ...batches.user.counts,
            skipped: skipped.user === true,
          },
        },
        operations: rows,
      },
      customerId,
    );
    const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, `feed-timing-${identity}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600 },
    );
    records.push(record);
  }
  return records;
}

/**
 * Time the seven operations of both entities on a connected review stack, and
 * return the record of design section 8.
 *
 * Every body parses through its request schema of the commit under test. Every
 * answer is checked, and a failed check ends the run with no record. A 401 answer
 * signs in again outside the timed span and repeats its sample.
 */
export async function measureEntityKitTiming({
  request,
  ca,
  publicOrigin,
  redis,
  mock,
}) {
  const contracts = await contractsOfTheCommit();
  const customer = mock.customerId;
  const session = { cookie: null, csrfToken: null };

  /** Sign in as the review administrator through the simulated provider. */
  const signIn = async () => {
    const start = await request(`${publicOrigin}/api/auth/login`, { ca });
    assert.equal(start.status, 303, start.text);
    const cookie = start.headers['set-cookie'][0].split(';')[0];
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('review_identity', 'administrator');
    const granted = await request(authorize, { ca });
    assert.equal(granted.status, 303, granted.text);
    const finish = await request(new URL(granted.headers.location), {
      ca,
      cookie,
    });
    assert.equal(finish.status, 303, finish.text);
    const sessionCookie = finish.headers['set-cookie']
      ?.find((entry) => entry.startsWith('__Host-cc-session='))
      ?.split(';')[0];
    assert.ok(sessionCookie, 'The review sign-in returned no session.');
    const active = JSON.parse(
      (
        await request(`${publicOrigin}/api/auth/session`, {
          ca,
          cookie: sessionCookie,
        })
      ).text,
    );
    session.cookie = sessionCookie;
    session.csrfToken = active.csrfToken;
  };
  const headers = () => ({
    origin: publicOrigin,
    'x-csrf-token': session.csrfToken,
  });
  const call = (path, options = {}) =>
    request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: { ...headers(), ...options.headers },
    });
  /** One call that repeats its sample after a 401 answer, outside the timed span. */
  const callWithSignIn = async (path, options) => {
    for (;;) {
      const answer = await call(path, options);
      if (answer.status !== 401) return answer;
      await signIn();
    }
  };

  await signIn();

  // Setup, outside every timed span: connect the mock credential as the
  // integration flow does, then run both full syncs and wait for each one.
  const staged = await callWithSignIn('/api/google-connection/candidates', {
    method: 'POST',
    body: {
      id: randomUUID(),
      clientId: mock.key.client_id,
      subject: mock.adminEmail,
      serviceAccount: mock.key,
    },
  });
  assert.equal(staged.status, 201, staged.text);
  const confirmed = await callWithSignIn(
    `/api/google-connection/candidates/${JSON.parse(staged.text).id}/confirm`,
    {
      method: 'POST',
      body: { customerId: mock.customerId, confirmed: true },
    },
  );
  assert.ok([200, 201].includes(confirmed.status), confirmed.text);

  const waitForSync = async (entity) => {
    const path = `/api/${PLURAL[entity]}/sync`;
    const started = await callWithSignIn(path, { method: 'POST', body: {} });
    assert.ok([200, 201].includes(started.status), started.text);
    const deadline = Date.now() + SYNC_TIMEOUT_SECONDS * 1000;
    for (;;) {
      const answer = await callWithSignIn(path);
      assert.equal(answer.status, 200, answer.text);
      const state = JSON.parse(answer.text).sync;
      if (state.status !== 'running') {
        assert.equal(state.status, 'ready', JSON.stringify(state));
        assert.equal(state.failure, null, JSON.stringify(state));
        return state;
      }
      assert.ok(
        Date.now() < deadline,
        `The ${entity} sync did not settle within ${SYNC_TIMEOUT_SECONDS} s.`,
      );
      await delay(2000);
    }
  };
  await waitForSync('device');
  await waitForSync('user');

  const pageOf = async (entity, body) => {
    const answer = await callWithSignIn(`/api/${PLURAL[entity]}/query`, {
      method: 'POST',
      body,
    });
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text).page;
  };
  const counts = {};
  const rowIds = {};
  for (const entity of ENTITIES) {
    const pageBody = contracts[entity].query.parse({ limit: PAGE_LIMIT });
    const limitBody = contracts[entity].query.parse({ limit: ROW_LIMIT });
    counts[entity] = (await pageOf(entity, pageBody)).matching;
    const rows = (await pageOf(entity, limitBody)).rows;
    assert.equal(
      rows.length,
      ROW_LIMIT,
      `The ${PLURAL[entity]} page names ${rows.length} rows, not ${ROW_LIMIT}.`,
    );
    rowIds[entity] = rows.map((row) => String(row[ID_FIELD[entity]]));
  }

  const tabIds = { device: randomUUID(), user: randomUUID() };
  const queryBody = (entity) =>
    contracts[entity].query.parse({ limit: PAGE_LIMIT });
  const byIdsBody = (entity) =>
    contracts[entity].byIds.parse(
      entity === 'device'
        ? { deviceIds: rowIds.device }
        : { userIds: rowIds.user },
    );
  const selectionChangeBody = (entity) =>
    contracts[entity].selectionChange.parse({
      gridId: PLURAL[entity],
      tabId: tabIds[entity],
      ops: [{ op: 'selectAll', predicates: [] }],
    });
  const selectionResolveBody = (entity) =>
    contracts[entity].selectionResolve.parse({
      gridId: PLURAL[entity],
      tabId: tabIds[entity],
      rowIds: rowIds[entity].slice(0, STREAM_LIMIT),
      ...(entity === 'device' ? { groupRoutes: [] } : {}),
    });

  const verifyPage = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { page } = JSON.parse(answer.text);
    assert.equal(page.matching, counts[entity], `${PLURAL[entity]} matching`);
    assert.equal(page.rows.length, Math.min(PAGE_LIMIT, counts[entity]));
  };
  const bodyBytes = {
    device: Buffer.byteLength(JSON.stringify(byIdsBody('device'))),
    user: Buffer.byteLength(JSON.stringify(byIdsBody('user'))),
  };
  const verifyRows = (answer, entity) => {
    assert.equal(
      answer.status,
      200,
      `${PLURAL[entity]} by-ids answered ${answer.status} for a ` +
        `${bodyBytes[entity]}-byte body: ${answer.text}`,
    );
    const { rows } = JSON.parse(answer.text);
    assert.equal(rows.length, rowIds[entity].length, `${PLURAL[entity]} rows`);
    const returned = new Set(rows.map((row) => String(row[ID_FIELD[entity]])));
    for (const id of rowIds[entity])
      assert.ok(
        returned.has(id),
        `A ${entity} row is missing from the answer.`,
      );
  };
  const verifySelection = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { selection } = JSON.parse(answer.text);
    assert.equal(selection.selectedCount, counts[entity]);
  };
  const verifyResolve = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { selected } = JSON.parse(answer.text);
    const ids = rowIds[entity].slice(0, STREAM_LIMIT);
    assert.equal(Object.keys(selected).length, ids.length);
    for (const id of ids)
      assert.equal(selected[id], true, `A ${entity} row is not selected.`);
  };

  // Every stream operation opens its own readers outside every timed span and
  // closes them after its last round, so stream-1 runs with one reader and
  // stream-20 with `STREAM_READERS` (design section 8, operation table).
  const expected = {
    device: rowIds.device.slice(0, STREAM_LIMIT),
    user: rowIds.user.slice(0, STREAM_LIMIT),
  };
  const openReadyStream = async () => {
    const state = openEventStream({
      ca,
      publicOrigin,
      cookie: session.cookie,
      expected,
    });
    try {
      const deadline = Date.now() + 30_000;
      while (state.status === null) {
        assert.ok(
          Date.now() < deadline,
          'An open event stream did not answer within 30 s.',
        );
        await delay(50);
      }
      assert.equal(state.status, 200);
      return state;
    } catch (error) {
      state.stream.destroy();
      throw error;
    }
  };
  const closeStream = (state) => state.stream.destroy();
  const makeStreamEvent = (entity) =>
    eventShape(contracts.entityEventSchema, {
      jobId: randomUUID(),
      entityType: entity,
      ids: expected[entity],
    });
  const publishEvent = async (event) => {
    await redis.publish(
      contracts.entityEventsChannel(customer),
      JSON.stringify(event),
    );
  };

  const plan = {
    'grid-page-miss': (entity) => ({
      prepare: () => redis.incr(contracts.queryGenerationKey(entity, customer)),
      path: `/api/${PLURAL[entity]}/query`,
      body: queryBody(entity),
      verify: (answer) => verifyPage(answer, entity),
    }),
    'grid-page-hit': (entity) => ({
      path: `/api/${PLURAL[entity]}/query`,
      body: queryBody(entity),
      verify: (answer) => verifyPage(answer, entity),
    }),
    'row-reads': (entity) => ({
      path: `/api/${PLURAL[entity]}/by-ids`,
      body: byIdsBody(entity),
      verify: (answer) => verifyRows(answer, entity),
    }),
    'selection-change': (entity) => ({
      path: `/api/${PLURAL[entity]}/selection/ops`,
      body: selectionChangeBody(entity),
      verify: (answer) => verifySelection(answer, entity),
    }),
    'selection-resolve': (entity) => ({
      path: `/api/${PLURAL[entity]}/selection/resolve`,
      body: selectionResolveBody(entity),
      verify: (answer) => verifyResolve(answer, entity),
    }),
  };

  /** One timed sample of a request operation. */
  const timeRequest = async (operation, entity) => {
    const step = plan[operation](entity);
    for (;;) {
      if (step.prepare) await step.prepare();
      const started = process.hrtime.bigint();
      const answer = await call(step.path, { method: 'POST', body: step.body });
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (answer.status === 401) {
        await signIn();
        continue;
      }
      step.verify(answer);
      return elapsed;
    }
  };
  const rows = [];
  for (const operation of OPERATIONS) {
    if (operation === 'grid-page-hit')
      for (const entity of ENTITIES)
        verifyPage(
          await callWithSignIn(`/api/${PLURAL[entity]}/query`, {
            method: 'POST',
            body: queryBody(entity),
          }),
          entity,
        );
    let taken;
    if (operation === 'stream-1' || operation === 'stream-20')
      taken = await timeStreamOperation({
        operation,
        openStream: openReadyStream,
        closeStream,
        makeEvent: makeStreamEvent,
        publish: publishEvent,
      });
    else {
      taken = { device: [], user: [] };
      const warmupRounds = WARMUPS * ENTITIES.length;
      const sampleRounds = SAMPLES * ENTITIES.length;
      for (let index = 0; index < warmupRounds + sampleRounds; index++) {
        const entity = ENTITIES[index % ENTITIES.length];
        const elapsed = await timeRequest(operation, entity);
        if (index >= warmupRounds) taken[entity].push(elapsed);
      }
    }
    for (const entity of ENTITIES) {
      assert.equal(taken[entity].length, SAMPLES);
      rows.push({
        operation,
        entity: PLURAL[entity],
        samples: taken[entity].length,
        warmups: WARMUPS,
        ...summarize(taken[entity]),
      });
    }
    process.stdout.write(
      `entity kit timing: ${operation} done, ${rows.length} rows\n`,
    );
  }

  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      mockVersion: mock.version,
      tier: mock.tier,
      entities: { devices: counts.device, users: counts.user },
      operations: rows,
    },
    customer,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'entity-kit-timing.json'),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}

/**
 * The five scoped read operations of S1 design section 5, in table order. The
 * entities alternate as `measureEntityKitTiming` alternates its own operations.
 */
export const SCOPED_READ_OPERATIONS = [
  'scoped-row-reads',
  'scoped-org-units',
  'scoped-fleet-status',
  'scoped-selection-change',
  'scoped-selection-resolve',
];

/** The open scoped sessions of EC12. */
export const SCOPED_SESSIONS = [20, 100];

/**
 * One signed-in review session of the scoped passes: the cookie and CSRF token,
 * a sign-in, one call, and one call that repeats after a 401 answer outside the
 * caller's timed span.
 */
export function reviewSession({ request, ca, publicOrigin, identity }) {
  const session = { cookie: null, csrfToken: null };
  const signIn = () =>
    signInReviewIdentity({ request, ca, publicOrigin, identity, session });
  const call = (path, options = {}) =>
    request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: {
        origin: publicOrigin,
        'x-csrf-token': session.csrfToken,
        ...options.headers,
      },
    });
  /** One call that repeats its sample after a 401 answer, outside the timed span. */
  const callWithSignIn = async (path, options) => {
    for (;;) {
      const answer = await call(path, options);
      if (answer.status !== 401) return answer;
      await signIn();
    }
  };
  return { identity, session, signIn, call, callWithSignIn };
}

/** The reason of one refusal body, or null when the answer carries none. */
function refusalReason(answer) {
  try {
    const body = JSON.parse(answer.text);
    return typeof body?.reason === 'string' ? body.reason : null;
  } catch {
    return null;
  }
}

/**
 * Time the five scoped read operations of S1 design section 5 for one review
 * identity: `scoped-row-reads`, `scoped-org-units`, `scoped-fleet-status`,
 * `scoped-selection-change`, and `scoped-selection-resolve`.
 *
 * The pass signs in through the simulated provider, reads the customer as
 * `measureGridPageTiming` reads it, and runs no connection setup and no sync.
 * Setup stays outside every timed span: the identity's own page with `limit`
 * `ROW_LIMIT` names the inside IDs, and the `administrator` page names the
 * outside IDs that the identity's page lacks. The by-ids body holds the inside
 * IDs, then the outside IDs, to `ROW_LIMIT` IDs in all.
 *
 * Every sample checks its own answer, so an outside row or a missing inside row
 * fails the pass. An entity whose identity page holds no row is skipped and
 * recorded with its counts, and the device entity must run.
 *
 * `cleanRecord` applies, so the record holds no customer, email, URL, or path.
 */
export async function measureScopedReadTiming({
  request,
  ca,
  publicOrigin,
  identity,
}) {
  const contracts = await contractsOfTheCommit();
  const own = reviewSession({ request, ca, publicOrigin, identity });
  const administrator = reviewSession({
    request,
    ca,
    publicOrigin,
    identity: 'administrator',
  });

  await own.signIn();
  await administrator.signIn();

  // The customer of the record guard. The pass reads it and starts no sync.
  const syncAnswer = await own.callWithSignIn('/api/devices/sync');
  assert.equal(syncAnswer.status, 200, syncAnswer.text);
  const customer = JSON.parse(syncAnswer.text).sync.customerId;
  assert.equal(typeof customer, 'string');

  const pageBody = (entity) =>
    contracts[entity].query.parse({ limit: ROW_LIMIT });
  const pageOf = async (owner, entity) => {
    const answer = await owner.callWithSignIn(`/api/${PLURAL[entity]}/query`, {
      method: 'POST',
      body: pageBody(entity),
    });
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text).page;
  };

  const pageIds = {};
  const adminIds = {};
  const matching = {};
  for (const entity of ENTITIES) {
    const page = await pageOf(own, entity);
    assert.ok(
      Number.isInteger(page.matching) && page.matching >= 0,
      `The ${PLURAL[entity]} matching count is an integer.`,
    );
    matching[entity] = page.matching;
    pageIds[entity] = page.rows.map((row) => String(row[ID_FIELD[entity]]));
    const adminPage = await pageOf(administrator, entity);
    adminIds[entity] = adminPage.rows.map((row) =>
      String(row[ID_FIELD[entity]]),
    );
  }

  // The inside IDs come first, then the outside IDs of the administrator page.
  const inside = {};
  const outside = {};
  const bodyIds = {};
  for (const entity of ENTITIES) {
    const own_ = new Set(pageIds[entity]);
    inside[entity] = pageIds[entity];
    outside[entity] = adminIds[entity]
      .filter((id) => !own_.has(id))
      .slice(0, Math.max(0, ROW_LIMIT - inside[entity].length));
    bodyIds[entity] = [...inside[entity], ...outside[entity]].slice(
      0,
      ROW_LIMIT,
    );
  }

  const skipped = {};
  for (const entity of ENTITIES)
    if (inside[entity].length === 0) skipped[entity] = true;
  const timed = ENTITIES.filter((entity) => !skipped[entity]);
  assert.equal(
    skipped.device === true,
    false,
    'The device entity of the scoped read timing holds no row for the identity.',
  );
  assert.ok(
    timed.length > 0,
    `The ${identity} scoped read timing times no entity.`,
  );

  const tabIds = { device: randomUUID(), user: randomUUID() };
  const resolveIds = {};
  for (const entity of ENTITIES)
    resolveIds[entity] = inside[entity].slice(0, STREAM_LIMIT);
  const unitCounts = { device: null, user: null };

  const verifyRowReads = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { rows } = JSON.parse(answer.text);
    assert.equal(
      rows.length,
      inside[entity].length,
      `The ${PLURAL[entity]} by-ids answer holds ${rows.length} rows, not ${inside[entity].length}.`,
    );
    const returned = new Set(rows.map((row) => String(row[ID_FIELD[entity]])));
    for (const id of inside[entity])
      assert.ok(
        returned.has(id),
        `An inside ${entity} row is missing from the answer.`,
      );
    for (const id of outside[entity])
      assert.equal(
        returned.has(id),
        false,
        `An outside ${entity} row is in the answer.`,
      );
  };
  const verifyOrgUnits = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    // The route answers the list inside `orgUnits` (devices.controller.ts, users.controller.ts).
    const { orgUnits } = JSON.parse(answer.text);
    const units = contracts.orgUnits[entity].parse(orgUnits);
    unitCounts[entity] = units.length;
  };
  const verifyFleetStatus = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    contracts.fleetStatus[entity].parse(JSON.parse(answer.text));
  };
  const verifySelectionChange = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { selection } = JSON.parse(answer.text);
    assert.equal(
      selection.selectedCount,
      matching[entity],
      `The ${PLURAL[entity]} selection holds ${selection.selectedCount} rows, not ${matching[entity]}.`,
    );
  };
  const verifySelectionResolve = (answer, entity) => {
    assert.equal(answer.status, 200, answer.text);
    const { selected } = JSON.parse(answer.text);
    assert.equal(Object.keys(selected).length, resolveIds[entity].length);
    for (const id of resolveIds[entity])
      assert.equal(selected[id], true, `A ${entity} row is not selected.`);
  };

  const steps = {
    'scoped-row-reads': (entity) => ({
      path: `/api/${PLURAL[entity]}/by-ids`,
      body: contracts[entity].byIds.parse(
        entity === 'device'
          ? { deviceIds: bodyIds[entity] }
          : { userIds: bodyIds[entity] },
      ),
      verify: (answer) => verifyRowReads(answer, entity),
    }),
    'scoped-org-units': (entity) => ({
      path: `/api/${PLURAL[entity]}/org-units`,
      verify: (answer) => verifyOrgUnits(answer, entity),
    }),
    'scoped-fleet-status': (entity) => ({
      // The device route parses a required `timeZone` (device-fleet-status.ts). The user route
      // takes no query parameter.
      path:
        entity === 'device'
          ? `/api/${PLURAL[entity]}/fleet-status?timeZone=UTC`
          : `/api/${PLURAL[entity]}/fleet-status`,
      verify: (answer) => verifyFleetStatus(answer, entity),
    }),
    'scoped-selection-change': (entity) => ({
      path: `/api/${PLURAL[entity]}/selection/ops`,
      body: contracts[entity].selectionChange.parse({
        gridId: PLURAL[entity],
        tabId: tabIds[entity],
        ops: [{ op: 'selectAll', predicates: [] }],
      }),
      verify: (answer) => verifySelectionChange(answer, entity),
    }),
    'scoped-selection-resolve': (entity) => ({
      path: `/api/${PLURAL[entity]}/selection/resolve`,
      body: contracts[entity].selectionResolve.parse({
        gridId: PLURAL[entity],
        tabId: tabIds[entity],
        rowIds: resolveIds[entity],
        ...(entity === 'device' ? { groupRoutes: [] } : {}),
      }),
      verify: (answer) => verifySelectionResolve(answer, entity),
    }),
  };

  /** One timed sample: the span covers the request only, never a 401 repeat. */
  const timeStep = async (step) => {
    for (;;) {
      const started = process.hrtime.bigint();
      const answer = await own.call(
        step.path,
        step.body === undefined ? {} : { method: 'POST', body: step.body },
      );
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (answer.status === 401) {
        await own.signIn();
        continue;
      }
      step.verify(answer);
      return elapsed;
    }
  };

  const rows = [];
  for (const operation of SCOPED_READ_OPERATIONS) {
    const taken = { device: [], user: [] };
    const warmupRounds = WARMUPS * timed.length;
    const sampleRounds = SAMPLES * timed.length;
    for (let index = 0; index < warmupRounds + sampleRounds; index += 1) {
      const entity = timed[index % timed.length];
      const elapsed = await timeStep(steps[operation](entity));
      if (index >= warmupRounds) taken[entity].push(elapsed);
    }
    for (const entity of timed) {
      assert.equal(taken[entity].length, SAMPLES);
      rows.push({
        operation,
        entity: PLURAL[entity],
        samples: taken[entity].length,
        warmups: WARMUPS,
        inside: inside[entity].length,
        outside: outside[entity].length,
        ...(operation === 'scoped-org-units'
          ? { units: unitCounts[entity] }
          : {}),
        ...summarize(taken[entity]),
      });
    }
    process.stdout.write(
      `scoped read timing: ${operation} done, ${rows.length} rows\n`,
    );
  }

  const entities = {};
  for (const entity of ENTITIES)
    entities[PLURAL[entity]] = {
      matching: matching[entity],
      inside: inside[entity].length,
      outside: outside[entity].length,
      skipped: skipped[entity] === true,
    };
  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      identity,
      entities,
      operations: rows,
    },
    customer,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `scoped-read-timing-${identity}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}

/** Open one scoped reader and answer at its response status, before any timed span. */
async function openScopedReader({
  ca,
  publicOrigin,
  cookie,
  expected,
  refuseOutside,
  timeoutMs = STREAM_TIMEOUT_MS,
}) {
  const state = openEventStream({
    ca,
    publicOrigin,
    cookie,
    expected,
    refuseOutside,
  });
  const deadline = Date.now() + timeoutMs;
  try {
    while (state.status === null) {
      assert.ok(
        Date.now() < deadline,
        `An open scoped event stream did not answer within ${timeoutMs} ms.`,
      );
      await delay(50);
    }
    assert.equal(state.status, 200, 'The scoped event stream did not open.');
    return state;
  } catch (error) {
    state.stream.destroy();
    throw error;
  }
}

/**
 * Time the stream of S1 design section 5 and EC12 at each open scoped session
 * count: one batch of `FEED_LIMIT` inside IDs and `FEED_LIMIT` outside IDs,
 * interleaved, timed from the publish to the matching frame at every reader.
 *
 * Each reader holds its own session, so the pass signs in once per reader before
 * the first round. The group opens outside every timed span. A frame that holds
 * one outside ID at any reader fails the pass, and an open answer other than 200
 * stops it with the session count and the answer.
 *
 * `cleanRecord` applies, so the record holds no customer, email, URL, or path.
 * `transport.openReader` and `transport.timeoutMs` replace the real reader and
 * its timeout, so the unit test runs the whole pass without a network.
 */
export async function measureScopedStreamTiming({
  request,
  ca,
  publicOrigin,
  redis,
  customerId,
  identity,
  sessions = SCOPED_SESSIONS,
  transport = {},
}) {
  const contracts = await contractsOfTheCommit();
  const timeoutMs = transport.timeoutMs ?? STREAM_TIMEOUT_MS;
  const openReader = transport.openReader ?? openScopedReader;
  assert.ok(
    Array.isArray(sessions) && sessions.length > 0,
    'The scoped stream timing names at least one session count.',
  );
  for (const count of sessions)
    assert.ok(
      Number.isInteger(count) && count > 0,
      'A scoped session count is a positive integer.',
    );
  const scoped = reviewSession({ request, ca, publicOrigin, identity });
  const administrator = reviewSession({
    request,
    ca,
    publicOrigin,
    identity: 'administrator',
  });
  await scoped.signIn();
  await administrator.signIn();

  // The administrator page names the candidates, and the scoped by-ids answer
  // names the inside IDs. The rest of the page lies outside the scope.
  const batches = {};
  for (const entity of ENTITIES) {
    const answer = await administrator.callWithSignIn(
      `/api/${PLURAL[entity]}/query`,
      {
        method: 'POST',
        body: contracts[entity].query.parse({ limit: ROW_LIMIT }),
      },
    );
    assert.equal(answer.status, 200, answer.text);
    const pageIds = JSON.parse(answer.text).page.rows.map((row) =>
      String(row[ID_FIELD[entity]]),
    );
    const scopedAnswer = await scoped.callWithSignIn(
      `/api/${PLURAL[entity]}/by-ids`,
      {
        method: 'POST',
        body: contracts[entity].byIds.parse(
          entity === 'device' ? { deviceIds: pageIds } : { userIds: pageIds },
        ),
      },
    );
    assert.equal(scopedAnswer.status, 200, scopedAnswer.text);
    const answered = new Set(
      JSON.parse(scopedAnswer.text).rows.map((row) =>
        String(row[ID_FIELD[entity]]),
      ),
    );
    const inside = pageIds
      .filter((id) => answered.has(id))
      .slice(0, FEED_LIMIT);
    const outside = pageIds
      .filter((id) => !answered.has(id))
      .slice(0, FEED_LIMIT);
    // Interleave the two halves, inside first, so the inside IDs keep their order.
    const ids = [];
    for (
      let index = 0;
      index < Math.max(inside.length, outside.length);
      index++
    ) {
      if (index < inside.length) ids.push(inside[index]);
      if (index < outside.length) ids.push(outside[index]);
    }
    batches[entity] = {
      inside,
      outside,
      ids,
      counts: {
        page: pageIds.length,
        inside: inside.length,
        outside: outside.length,
      },
    };
  }
  const timed = ENTITIES.filter(
    (entity) =>
      batches[entity].inside.length > 0 && batches[entity].outside.length > 0,
  );
  assert.ok(
    timed.includes('device'),
    'The device batch needs one inside ID and one outside ID for the scoped stream timing.',
  );

  const expected = {};
  for (const entity of ENTITIES) expected[entity] = batches[entity].inside;
  const channel = contracts.entityEventsChannel(customerId);
  const publish = (event) => redis.publish(channel, JSON.stringify(event));
  const rows = [];

  for (const count of sessions) {
    // One session per reader (guard T4): every reader carries its own cookie.
    const cookies = [];
    for (let index = 0; index < count; index += 1) {
      const reader = { cookie: null, csrfToken: null };
      await signInReviewIdentity({
        request,
        ca,
        publicOrigin,
        identity,
        session: reader,
      });
      cookies.push(reader.cookie);
    }
    const taken = await timeStreamOperation({
      operation: `scoped-stream-${count}`,
      readers: count,
      openStream: async (index) => {
        try {
          return await openReader({
            ca,
            publicOrigin,
            cookie: cookies[index],
            expected,
            refuseOutside: true,
            timeoutMs,
          });
        } catch (error) {
          throw new Error(
            `The ${count}-session scoped reader answered: ${error.message}`,
          );
        }
      },
      closeStream: (state) => state.stream.destroy(),
      makeEvent: (entity) =>
        eventShape(contracts.entityEventSchema, {
          jobId: randomUUID(),
          entityType: entity,
          ids: batches[entity].ids,
        }),
      publish,
      entities: timed,
      timeoutMs,
    });
    for (const entity of timed) {
      assert.equal(taken[entity].length, SAMPLES);
      rows.push({
        operation: `scoped-stream-${count}`,
        entity: PLURAL[entity],
        sessions: count,
        samples: taken[entity].length,
        warmups: WARMUPS,
        inside: batches[entity].inside.length,
        outside: batches[entity].outside.length,
        ...summarize(taken[entity]),
      });
    }
    process.stdout.write(
      `scoped stream timing: scoped-stream-${count} done, ${rows.length} rows\n`,
    );
  }

  const entities = {};
  for (const entity of ENTITIES)
    entities[PLURAL[entity]] = {
      ...batches[entity].counts,
      skipped: !timed.includes(entity),
    };
  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      identity,
      sessions,
      entities,
      operations: rows,
    },
    customerId,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `scoped-stream-timing-${identity}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}

/**
 * Time the access reads of S1 design section 5 at the E4 maxima of the OU design:
 * `access-roles`, `access-collections`, `access-assignments` with `limit` 100,
 * `access-org-units`, and `access-me`, and then `access-me` as `scopedIdentity`.
 *
 * Setup runs as the `administrator` through the access write routes and the
 * contract schemas of the commit under test, outside every timed span: roles until
 * the list holds `ACCESS_LIMITS.roles`, collections until the list holds
 * `ACCESS_LIMITS.collections`, and assignments of the scoped identity until it
 * holds `ACCESS_LIMITS.assignmentsPerPrincipal`. Each collection holds one unit of
 * `GET /api/access/org-units`, in list order, with Include descendants. A
 * `limit-reached` answer before the count stops the pass.
 *
 * The new assignments change the scope of the scoped identity, so the pass runs
 * after every scoped pass of the run. `cleanRecord` applies, so the record holds
 * no customer, email, URL, or path.
 */
export async function measureAccessReadTiming({
  request,
  ca,
  publicOrigin,
  scopedIdentity,
}) {
  const contracts = await contractsOfTheCommit();
  const access = contracts.access;
  const administrator = reviewSession({
    request,
    ca,
    publicOrigin,
    identity: 'administrator',
  });
  await administrator.signIn();

  // The customer of the record guard. The pass reads it and starts no sync.
  const syncAnswer = await administrator.callWithSignIn('/api/devices/sync');
  assert.equal(syncAnswer.status, 200, syncAnswer.text);
  const customer = JSON.parse(syncAnswer.text).sync.customerId;
  assert.equal(typeof customer, 'string');

  const read = async (path) => {
    const answer = await administrator.callWithSignIn(path);
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text);
  };
  /** One access write of the setup. A limit answer before the count stops the pass. */
  const create = async (path, body, limit) => {
    const answer = await administrator.callWithSignIn(path, {
      method: 'POST',
      body,
    });
    if (refusalReason(answer) === 'limit-reached')
      throw new Error(
        `The ${limit} limit answered limit-reached before the E4 maximum.`,
      );
    assert.equal(answer.status, 201, answer.text);
    return answer;
  };

  // Roles: the list includes the two built-in roles (E4, default 18).
  const rolesBefore = access.roleList.parse(await read('/api/access/roles'));
  for (
    let index = rolesBefore.items.length;
    index < access.limits.roles;
    index++
  )
    await create(
      '/api/access/roles',
      access.createRole.parse({
        name: `Timing role ${index}`,
        permissions: ['devices:read'],
      }),
      'role',
    );
  const roles = access.roleList.parse(await read('/api/access/roles'));
  assert.equal(
    roles.items.length,
    access.limits.roles,
    'The role list does not hold the E4 maximum after the setup.',
  );

  // Collections: each holds one unit of the list, in list order, with descendants.
  const units = access.orgUnits.parse(await read('/api/access/org-units'));
  assert.ok(units.units.length > 0, 'The hierarchy holds no OrgUnit.');
  const collectionsBefore = access.collectionList.parse(
    await read('/api/access/collections'),
  );
  for (
    let index = collectionsBefore.items.length;
    index < access.limits.collections;
    index++
  )
    await create(
      '/api/access/collections',
      access.createCollection.parse({
        name: `Timing collection ${index}`,
        entries: [
          {
            orgUnitId: units.units[index % units.units.length].orgUnitId,
            includeDescendants: true,
          },
        ],
      }),
      'collection',
    );
  const collections = access.collectionList.parse(
    await read('/api/access/collections'),
  );
  assert.equal(
    collections.items.length,
    access.limits.collections,
    'The collection list does not hold the E4 maximum after the setup.',
  );

  // Assignments of the scoped identity, on distinct collections (E4, 50).
  const scoped = reviewSession({
    request,
    ca,
    publicOrigin,
    identity: scopedIdentity,
  });
  await scoped.signIn();
  const sessionAnswer = await scoped.callWithSignIn('/api/auth/session');
  assert.equal(sessionAnswer.status, 200, sessionAnswer.text);
  const scopedId = JSON.parse(sessionAnswer.text).identity?.id;
  assert.equal(
    typeof scopedId,
    'string',
    'The scoped identity of the access read timing holds no principal ID.',
  );
  const buildingTechnician = roles.items.find(
    (role) => role.name === 'Building Technician',
  );
  assert.ok(
    buildingTechnician,
    'The role list holds no Building Technician role.',
  );
  const minePath = `/api/access/assignments?limit=100&principalId=${scopedId}`;
  const mineBefore = access.assignmentPage.parse(await read(minePath));
  // A collection that the scoped identity already holds is no new assignment.
  const heldCollections = new Set(
    mineBefore.items
      .map((row) => row.collection?.collectionId)
      .filter((value) => typeof value === 'string'),
  );
  const fresh = collections.items.filter(
    (item) => !heldCollections.has(item.collectionId),
  );
  assert.ok(
    fresh.length >= access.limits.assignmentsPerPrincipal - mineBefore.total,
    'The collection list names too few collections for the scoped assignments.',
  );
  let held = mineBefore.total;
  while (held < access.limits.assignmentsPerPrincipal) {
    await create(
      '/api/access/assignments',
      access.createAssignment.parse({
        principalId: scopedId,
        roleId: buildingTechnician.roleId,
        collectionId: fresh[held % fresh.length].collectionId,
      }),
      'assignment',
    );
    held += 1;
  }
  const mine = access.assignmentPage.parse(await read(minePath));
  assert.equal(
    mine.total,
    access.limits.assignmentsPerPrincipal,
    'The scoped identity does not hold the E4 assignment maximum after the setup.',
  );

  // The counts every timed read must keep.
  const everyAssignment = access.assignmentPage.parse(
    await read('/api/access/assignments?limit=100'),
  );
  const counts = {
    roles: roles.items.length,
    collections: collections.items.length,
    entries: collections.items.reduce((sum, item) => sum + item.entryCount, 0),
    assignments: mine.total,
    assignmentsEveryPrincipal: everyAssignment.total,
    orgUnits: units.units.length,
  };

  const verify = {
    'access-roles': (answer) => {
      assert.equal(answer.status, 200, answer.text);
      const value = access.roleList.parse(JSON.parse(answer.text));
      assert.equal(value.items.length, counts.roles);
    },
    'access-collections': (answer) => {
      assert.equal(answer.status, 200, answer.text);
      const value = access.collectionList.parse(JSON.parse(answer.text));
      assert.equal(value.items.length, counts.collections);
    },
    'access-assignments': (answer) => {
      assert.equal(answer.status, 200, answer.text);
      const value = access.assignmentPage.parse(JSON.parse(answer.text));
      assert.equal(value.total, counts.assignmentsEveryPrincipal);
    },
    'access-org-units': (answer) => {
      assert.equal(answer.status, 200, answer.text);
      const value = access.orgUnits.parse(JSON.parse(answer.text));
      assert.equal(value.units.length, counts.orgUnits);
    },
    'access-me': (answer) => {
      assert.equal(answer.status, 200, answer.text);
      access.me.parse(JSON.parse(answer.text));
    },
  };
  const plan = [
    ['access-roles', '/api/access/roles'],
    ['access-collections', '/api/access/collections'],
    ['access-assignments', '/api/access/assignments?limit=100'],
    ['access-org-units', '/api/access/org-units'],
    ['access-me', '/api/access/me'],
  ];
  /** One timed sample: the span covers the request only, never a 401 repeat. */
  const timeRead = async (owner, path, check) => {
    for (;;) {
      const started = process.hrtime.bigint();
      const answer = await owner.call(path);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (answer.status === 401) {
        await owner.signIn();
        continue;
      }
      check(answer);
      return elapsed;
    }
  };
  /** The scoped read answers the assignment maximum that the setup reached. */
  const verifyScopedMe = (answer) => {
    assert.equal(answer.status, 200, answer.text);
    const value = access.me.parse(JSON.parse(answer.text));
    assert.equal(
      value.assignments.length,
      counts.assignments,
      'The scoped access read does not answer the E4 assignment maximum.',
    );
  };

  const rows = [];
  for (const [operation, path] of plan) {
    const taken = [];
    for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
      const elapsed = await timeRead(administrator, path, verify[operation]);
      if (index >= WARMUPS) taken.push(elapsed);
    }
    assert.equal(taken.length, SAMPLES);
    rows.push({
      operation,
      identity: 'administrator',
      samples: taken.length,
      warmups: WARMUPS,
      ...summarize(taken),
    });
    process.stdout.write(
      `access read timing: ${operation} done, ${rows.length} rows\n`,
    );
  }
  // The access read of the scoped identity runs last: its new assignments changed
  // its scope (S1 design section 5).
  const scopedTaken = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const elapsed = await timeRead(scoped, '/api/access/me', verifyScopedMe);
    if (index >= WARMUPS) scopedTaken.push(elapsed);
  }
  assert.equal(scopedTaken.length, SAMPLES);
  rows.push({
    operation: 'access-me',
    identity: scopedIdentity,
    samples: scopedTaken.length,
    warmups: WARMUPS,
    assignments: counts.assignments,
    ...summarize(scopedTaken),
  });

  const record = cleanRecord(
    {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      date: new Date().toISOString(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      scopedIdentity,
      limits: {
        roles: access.limits.roles,
        collections: access.limits.collections,
        entries: access.limits.entries,
        assignmentsPerPrincipal: access.limits.assignmentsPerPrincipal,
      },
      counts,
      operations: rows,
    },
    customer,
  );
  const folder = process.env.CC_ENTITY_KIT_TIMING_OUTPUT ?? DEFAULT_OUTPUT;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'access-read-timing.json'),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  return record;
}
