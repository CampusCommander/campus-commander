/**
 * Runs the batch reconcile against a synthetic PostgreSQL and the admin SDK mock. One settled
 * update batch settles three read-backs through the verify claim, the SQL publication, the entity
 * application, and the audit row. The other cases prove that an answer failure keeps the item
 * unknown, that a quota answer retries inside its wait limits, that the verify lease renews while
 * a read waits, and that a replaced attempt publishes nothing.
 * Docker and the qualified image in deployment/postgres/qualification.json are required.
 * Run the file inside `nx run worker:test`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { startMock } from '@campuscommander/admin-sdk-mock';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import {
  GoogleBatchService,
  GoogleDeviceReader,
  validateServiceAccount,
} from '@campus/google-connection';
import {
  fakeGoogle,
  perKey,
  testClock,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  loadMigrations,
  migrate,
  provision,
} from '../../deployment/postgres/index.mjs';
import { createDeviceExportStore } from './device-export-store.ts';
import { JobBatchReconcile } from './job-batch-reconcile.ts';

const qualification = JSON.parse(
  await readFile(
    new URL('../../deployment/postgres/qualification.json', import.meta.url),
    'utf8',
  ),
);
const scopes = ['device-inventory', 'device-changes'].map(
  (id) => GOOGLE_CAPABILITIES.find((capability) => capability.id === id).scope,
);

let mock;
let domain;
let credential;
let container;
let fixtureVolumes = [];
let port;
let secret;
let admin;
let migrator;
let runtime;
let store;
let folder;
const reader = new GoogleDeviceReader();
/** The mock device list, read once. The mock list does not reflect later batch writes. */
const seeded = [];

const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const dockerHas = (object, name) => {
  try {
    return docker(object, 'inspect', name) !== '';
  } catch {
    return false;
  }
};

const mountedVolumes = (name) =>
  docker(
    'inspect',
    '--format',
    '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
    name,
  )
    .split('\n')
    .filter(Boolean);

async function connectAdmin() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const client = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
      ['password']: secret,
      connectionTimeoutMillis: 1_000,
    });
    try {
      await client.connect();
      return client;
    } catch {
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error('The synthetic PostgreSQL did not start.');
}

const cipher = { open: () => credential };
/** The entity cache of one run. A `records` array collects the publish calls. */
const deviceCache = (records = []) => ({
  extendMembers: async () => undefined,
  removeMembers: async () => undefined,
  remove: async () => undefined,
  setRecords: async () => undefined,
  increment: async () => undefined,
  publish: async (channel, payload) => {
    records.push({ channel, payload: JSON.parse(payload) });
  },
  release: async () => 1,
  close: async () => undefined,
});

/** The database port of the reconcile over the runtime pool, as the worker wiring builds it. */
const database = {
  query: (sql, values) => runtime.query(sql, values),
  async transaction(run) {
    const client = await runtime.connect();
    try {
      await client.query('BEGIN');
      const answer = await run({
        query: (sql, values) => client.query(sql, values),
      });
      await client.query('COMMIT');
      return answer;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  },
};

const reconcile = (options = {}) =>
  new JobBatchReconcile(
    options.database ?? database,
    cipher,
    store,
    options.cache ?? deviceCache(),
    options.reader ?? reader,
    options.timers ? { timers: options.timers } : {},
  );

const one = async (sql, values) => (await migrator.query(sql, values)).rows[0];

/** Seed the credential, the connection, and the confirmer that a device write job needs. */
async function seedConnection() {
  const credentialId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
     VALUES($1,1,$2,$3,'1234567890',$4)`,
    [
      credentialId,
      domain.customerId,
      JSON.stringify({
        format: 1,
        keyId: 'fixture',
        iv: 'abcdefghijklmnop',
        tag: 'abcdefghijklmnopqrstuv',
        ciphertext: 'Zml4dHVyZQ',
      }),
      domain.adminEmail,
    ],
  );
  const principal = await one(
    `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
     VALUES($1,'job-batch-reconcile',$2,$2,true) RETURNING id,permission_version`,
    [randomUUID(), `${randomUUID()}@example.org`],
  );
  const confirmer = { id: principal.id, version: principal.permission_version };
  for (const action of [
    'devices:bulk-actions',
    'devices:status',
    'devices:write',
  ])
    await migrator.query(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [
        principal.id,
        action,
        JSON.stringify({ kind: 'district', customerId: domain.customerId }),
      ],
    );
  await migrator.query(
    `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,
      observed_at,confirmed_by,encryption_key_id)
     VALUES($1,$2,1,$3,now(),$4,'fixture')`,
    [
      domain.customerId,
      credentialId,
      JSON.stringify({
        customerId: domain.customerId,
        primaryDomain: domain.primaryDomain,
        domains: [
          {
            name: domain.primaryDomain,
            primary: true,
            verified: true,
            aliases: [],
          },
        ],
      }),
      principal.id,
    ],
  );
  return confirmer;
}

/** Stage one JSON document through the store and answer its artifact ID. */
async function stageDocument(document) {
  const staged = await store.stageStream(
    { schemaVersion: 1, maxBytes: 4_000_000 },
    Readable.from([Buffer.from(JSON.stringify(document))]),
  );
  await store.publish(staged);
  return staged.artifactId;
}

/** Read one staged JSON document. */
async function readArtifact(artifactId) {
  const chunks = [];
  const stream = await store.openRead(artifactId);
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** One unknown item of a current result version. */
function unknownItem(operationNumber) {
  return {
    operationNumber,
    outcome: 'unknown',
    reason: 'verification-failed',
    googleStatus: null,
    googleReason: null,
    quotaRetries: 0,
    transientRetries: 0,
    observedAt: null,
    verifiedBy: null,
    fields: [],
    commandId: null,
    commandState: null,
    commandExpiresAt: null,
    commandExecutedAt: null,
    pollAfter: null,
    pollDeadlineAt: null,
  };
}

/** Insert the job, the preview, and the confirmer rows of one update job. */
async function createJob(confirmer, totalItems) {
  // The one-running index allows one running pipeline job per customer. A failed earlier test
  // leaves its job open, so the fixture closes it before it seeds the next one.
  await migrator.query(
    `UPDATE cc.job_batches SET status='skipped',close_reason='interrupted'
     WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE customer_id=$1) AND
       status IN ('starting','running')`,
    [domain.customerId],
  );
  await migrator.query(
    `UPDATE cc.jobs SET status='failed',finished_at=clock_timestamp()
     WHERE customer_id=$1 AND status IN ('running','needs-review')`,
    [domain.customerId],
  );
  const jobId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
      generation,target_count,correlation_id,batch_size,batch_count)
     VALUES($1,cc.job_display_id('UPD',nextval('cc.job_number_upd')),$2,
      'device-update','devices','needs-review',$3,1,$4,$5,$6,1)`,
    [
      jobId,
      domain.customerId,
      confirmer.id,
      totalItems,
      randomUUID(),
      Math.min(totalItems, 250),
    ],
  );
  const previewId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
      permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
      deprovision_reason,manifest_digest,expires_at)
     VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,1,
      'annotated-location',1,$5,$5,0,0,NULL,'manifest-digest',
      clock_timestamp()+interval '1 hour')`,
    [previewId, domain.customerId, confirmer.id, confirmer.version, totalItems],
  );
  await migrator.query(
    `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
      confirmer_permission_version,delegated_subject)
     VALUES($1,$2,'annotated-location',$3,$4,$5)`,
    [jobId, previewId, confirmer.id, confirmer.version, domain.adminEmail],
  );
  return jobId;
}

/**
 * One settled update batch with one unknown item per request, its input file, its current result
 * version, and a live verify claim. The devices of the calls are seeded in `cc.devices`.
 */
async function settledBatch(confirmer, requests) {
  const jobId = await createJob(confirmer, requests.length);
  const items = requests.map((request, index) => ({
    operationNumber: index + 1,
    entityId: request.deviceId,
    serialNumber: `S-${request.deviceId.slice(0, 8)}`,
    orgUnitPath: '/Schools/A',
    fields: [
      {
        field: 'annotatedLocation',
        baselineValue: null,
        requestedValue: request.requestedValue,
      },
    ],
  }));
  const inputArtifactId = await stageDocument({
    schemaVersion: 1,
    jobId,
    batch: 0,
    items,
  });
  await migrator.query(
    `INSERT INTO cc.job_audit_files(job_id,role,batch,artifact_id)
     VALUES($1,'batch-input',0,$2)`,
    [jobId, inputArtifactId],
  );
  const resultArtifactId = await stageDocument({
    schemaVersion: 1,
    jobId,
    batch: 0,
    attemptId: randomUUID(),
    version: 1,
    sending: [],
    items: items.map((item) => unknownItem(item.operationNumber)),
  });
  await migrator.query(
    `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,
      result_artifact_id,result_version,status,unknown,settled_at)
     VALUES($1,0,1,$2,$3,$4,1,'settled',$2,clock_timestamp())`,
    [jobId, items.length, inputArtifactId, resultArtifactId],
  );
  await migrator.query(`UPDATE cc.jobs SET unknown=$2 WHERE job_id=$1`, [
    jobId,
    items.length,
  ]);
  for (const request of requests)
    await migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
        annotated_location,last_entity_sync)
       VALUES($1,$2,$3,'/Schools/A','ACTIVE',NULL,clock_timestamp()-interval '1 hour')
       ON CONFLICT (customer_id,device_id) DO UPDATE SET
        annotated_location=EXCLUDED.annotated_location,
        last_entity_sync=EXCLUDED.last_entity_sync,
        removed_at=NULL`,
      [
        domain.customerId,
        request.deviceId,
        `S-${request.deviceId.slice(0, 8)}`,
      ],
    );
  const attempt = randomUUID();
  const claimed = await one(
    'SELECT cc.claim_job_batch_verification($1,$2,0,1,$3) AS result',
    [domain.customerId, jobId, attempt],
  );
  assert.equal(claimed.result.outcome, 'claimed');
  return { jobId, attempt, itemCount: items.length };
}

/** The seven keys of one batch reconcile body. */
const bodyOf = (jobId, attempt) => ({
  executionId: `b6c-${randomUUID().slice(0, 8)}`,
  customerId: domain.customerId,
  jobId,
  batch: 0,
  operationNumber: 'all',
  verifyAttempt: attempt,
  correlationId: randomUUID(),
});

/** Wait for one promise, and fail with `message` when it does not settle within `milliseconds`. */
async function withBound(promise, milliseconds, message) {
  let timer;
  const bound = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  try {
    await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/** Set the annotated location of one mock device through the production writer. */
async function setLocation(deviceId, value) {
  const result = await reader.patchDevices(
    credential,
    domain.customerId,
    [{ deviceId, fields: { annotatedLocation: value } }],
    AbortSignal.timeout(60_000),
  );
  const part = result.succeeded.get(deviceId);
  assert.ok(part, `${deviceId} was patched`);
  assert.equal(result.failed.get(deviceId), undefined);
}

/** A reader over a fake Google transport, so one device answers its own script. */
function fakeReader(replies, clock, random = () => 0.5) {
  const fake = fakeGoogle((part) => replies(part));
  class TransportBatchService extends GoogleBatchService {
    async execute(call) {
      return super.execute({ ...call, getClient: fake.getClient });
    }
  }
  return {
    fake,
    reader: new GoogleDeviceReader({
      batch: new TransportBatchService({
        now: clock.now,
        sleep: clock.sleep,
        random,
      }),
    }),
  };
}

/**
 * A fake clock that also drives the worker renewal timer. A Google sleep advances the clock to each
 * renewal instant and runs that renewal there, so renewals follow simulated time rather than the
 * test's real time.
 */
function scheduledClock() {
  const clock = {
    time: 0,
    waits: [],
    intervals: [],
    fired: [],
    timers: new Map(),
    nextId: 1,
    now: () => clock.time,
    random: () => 0,
    setInterval(handler, milliseconds) {
      const id = clock.nextId;
      clock.nextId += 1;
      clock.intervals.push(milliseconds);
      clock.timers.set(id, {
        handler,
        everyMs: milliseconds,
        dueAt: clock.time + milliseconds,
      });
      return id;
    },
    clearInterval(id) {
      clock.timers.delete(id);
    },
    async sleep(milliseconds, signal) {
      clock.waits.push(milliseconds);
      const target = clock.time + milliseconds;
      for (;;) {
        let due = null;
        for (const [id, timer] of clock.timers) {
          if (timer.dueAt > target) continue;
          if (due === null || timer.dueAt < due.timer.dueAt)
            due = { id, timer };
        }
        if (due === null) break;
        clock.time = due.timer.dueAt;
        clock.fired.push(clock.time);
        due.timer.dueAt += due.timer.everyMs;
        due.timer.handler();
        // Let the renewal statement run at its scheduled instant.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (!signal?.aborted) clock.time = target;
    },
  };
  return clock;
}

/** One device body of a GET answer, shaped as `DeviceObservation` reads it. A null field is left
 * out, because the Google device schema accepts a missing optional field but not a null one. */
const deviceBody = (deviceId, extra = {}) => {
  const body = {
    deviceId,
    serialNumber: `S-${deviceId.slice(0, 8)}`,
    orgUnitPath: '/Schools/A',
    status: 'ACTIVE',
  };
  for (const [key, value] of Object.entries(extra))
    if (value !== null && value !== undefined) body[key] = value;
  return body;
};

const quotaAnswer = {
  status: 429,
  body: {
    error: {
      code: 429,
      message: 'Rate Limit Exceeded',
      errors: [{ reason: 'rateLimitExceeded', message: 'Rate Limit Exceeded' }],
    },
  },
};

/** A quota answer that names a 120 second wait. `quotaMaxWaitSeconds` caps the wait at 60. */
const hintedQuotaAnswer = {
  ...quotaAnswer,
  headers: { 'Retry-After': '120' },
};

before(async () => {
  secret = randomUUID() + randomUUID();
  container = `cc-b6c-${randomUUID().slice(0, 8)}`;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--label',
    'campus-commander.test=CC-B6C',
    '-e',
    ['POSTGRES_PASSWORD', secret].join('='),
    '-p',
    '127.0.0.1::5432',
    qualification.image,
  );
  fixtureVolumes = mountedVolumes(container);
  port = Number(docker('port', container, '5432/tcp').split(':').at(-1));
  admin = await connectAdmin();
  const credentials = Object.fromEntries([
    ['password', secret],
    ['migrationPassword', secret],
  ]);
  await provision(admin, {
    application: {
      database: 'cc-app',
      role: 'cc-app',
      migrationRole: 'cc-migrator',
      ...credentials,
    },
    kestra: { database: 'cc-kestra', role: 'cc-kestra', ...credentials },
  });
  await admin.end();
  migrator = new pg.Pool({
    host: '127.0.0.1',
    port,
    user: 'cc-migrator',
    database: 'cc-app',
    ['password']: secret,
    max: 4,
  });
  await migrate(migrator, {
    runtimeRole: 'cc-app',
    migrations: await loadMigrations(),
  });
  runtime = new pg.Pool({
    host: '127.0.0.1',
    port,
    user: 'cc-app',
    database: 'cc-app',
    ['password']: secret,
    max: 4,
  });
  mock = await startMock();
  mock.useInProcess();
  domain = await mock.createDomain(
    { tier: 'small', seed: 'b6c-reconcile', counts: { devices: 8 } },
    {
      settings: {
        quota: { perMinute: 1_000_000, ceiling: 1_000_000, retryAfter: false },
        chromeQuota: {
          perMinute: 1_000_000,
          ceiling: 1_000_000,
          retryAfter: false,
        },
        concurrency: { perMethod: 64, perCustomer: 64 },
      },
    },
  );
  const key = mock.credential(domain.customerId, scopes);
  credential = {
    serviceAccount: validateServiceAccount(key, key.client_id),
    subject: domain.adminEmail,
  };
  folder = await mkdtemp(join(tmpdir(), 'cc-b6c-artifacts-'));
  store = await createDeviceExportStore({
    pool: runtime,
    location: folder,
    backend: 'local',
  });
  for await (const page of reader.devicePages(
    credential,
    domain.customerId,
    AbortSignal.timeout(60_000),
  ))
    seeded.push(...page);
  domain.confirmer = await seedConnection();
});

after(async () => {
  await store?.close().catch(() => undefined);
  await runtime?.end().catch(() => undefined);
  await migrator?.end().catch(() => undefined);
  await mock?.close().catch(() => undefined);
  if (folder) await rm(folder, { recursive: true, force: true });
  removeFixture();
});

function removeFixture() {
  if (!container) return;
  if (dockerHas('container', container)) docker('rm', '--force', container);
  for (const volume of fixtureVolumes) {
    if (dockerHas('volume', volume)) docker('volume', 'rm', volume);
  }
  assert.deepEqual(
    fixtureVolumes.filter((volume) => dockerHas('volume', volume)),
    [],
    'the fixture leaves no anonymous volume behind',
  );
  assert.equal(
    dockerHas('container', container),
    false,
    'the fixture leaves no container behind',
  );
}

test(
  'a settled update batch settles its read-backs through the SQL publication and the mock',
  { timeout: 180_000 },
  async () => {
    const [first, second] = seeded
      .filter((device) => device.status === 'ACTIVE')
      .slice(0, 2);
    assert.ok(first, 'the mock seeds an active device');
    await setLocation(first.deviceId, 'Room 12');
    await setLocation(second.deviceId, 'Room 99');
    const missing = `missing-${randomUUID()}`;
    const records = [];
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: first.deviceId, requestedValue: 'Room 12' },
      { deviceId: second.deviceId, requestedValue: 'Room 12' },
      { deviceId: missing, requestedValue: 'Room 12' },
    ]);
    const answer = await reconcile({ cache: deviceCache(records) }).run(
      bodyOf(batch.jobId, batch.attempt),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, { outcome: 'settled', verified: 3, settled: 3 });
    const row = await one(
      `SELECT result_version,result_artifact_id,succeeded,failed,unknown,verify_attempt
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    assert.equal(row.result_version, 2);
    assert.equal(row.succeeded, 1);
    assert.equal(row.failed, 2);
    assert.equal(row.unknown, 0);
    assert.equal(row.verify_attempt, null);
    const version = await readArtifact(row.result_artifact_id);
    assert.equal(version.version, 2);
    assert.equal(version.attemptId, batch.attempt);
    assert.deepEqual(version.sending, []);
    assert.deepEqual(
      version.items.map((item) => [item.outcome, item.reason]),
      [
        ['succeeded', null],
        ['failed', 'value-differs'],
        ['failed', 'not-found'],
      ],
    );
    assert.equal(version.items[0].verifiedBy, 'read-back');
    assert.deepEqual(version.items[0].fields, [
      { field: 'annotatedLocation', observedValue: 'Room 12' },
    ]);
    // One reconcile-result audit row records the version, and the batch-result row stays.
    const audit = (
      await migrator.query(
        `SELECT role,result_version,artifact_id FROM cc.job_audit_files
         WHERE job_id=$1 ORDER BY role`,
        [batch.jobId],
      )
    ).rows;
    assert.deepEqual(
      audit.map((entry) => [entry.role, entry.result_version]),
      [
        ['batch-input', null],
        ['reconcile-result', 2],
      ],
    );
    assert.equal(audit[1].artifact_id, row.result_artifact_id);
    // The entity application writes the observed value, its stamp, and the overlay.
    const device = await one(
      `SELECT annotated_location,annotated_location_observed_at,removed_at
       FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
      [domain.customerId, first.deviceId],
    );
    assert.equal(device.annotated_location, 'Room 12');
    assert.ok(device.annotated_location_observed_at instanceof Date);
    assert.equal(device.removed_at, null);
    const overlay = await one(
      `SELECT value,source,operation_number FROM cc.device_write_overlays
       WHERE customer_id=$1 AND device_id=$2 AND field='annotatedLocation'`,
      [domain.customerId, first.deviceId],
    );
    assert.equal(overlay.value, 'Room 12');
    assert.equal(overlay.source, 'read-back');
    assert.equal(overlay.operation_number, 1);
    // The 404 soft-deletes the seeded device.
    const removed = await one(
      `SELECT removed_at FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
      [domain.customerId, missing],
    );
    assert.ok(removed.removed_at instanceof Date);
    // Section 8 derives the job status and counters from the batch.
    const job = await one(
      'SELECT status,succeeded,failed,unknown,finished_at FROM cc.jobs WHERE job_id=$1',
      [batch.jobId],
    );
    assert.equal(job.status, 'completed-with-errors');
    assert.equal(job.succeeded, 1);
    assert.equal(job.failed, 2);
    assert.equal(job.unknown, 0);
    assert.ok(job.finished_at instanceof Date);
    // Only the top-level publication of the publish call carries the completed IDs and the batch.
    // The nested `job.publication` is the earlier fan-in value, so this check fails when the
    // service reads the nested value: the entity event then carries the fan-in IDs.
    const events = records.filter(
      (entry) => entry.payload.type === 'entity-batch',
    );
    assert.equal(events.length, 1);
    assert.deepEqual(
      events[0].payload.ids,
      [first.deviceId, second.deviceId].sort(),
    );
    assert.deepEqual(events[0].payload.removedIds, [missing]);
    assert.equal(events[0].payload.batch, 0);
    assert.equal(events[0].payload.batchCount, 1);
    const left = await one(
      `SELECT count(*)::integer AS count FROM cc.job_publications WHERE job_id=$1`,
      [batch.jobId],
    );
    assert.equal(left.count, 0, 'the service completed the publication');
    // The next B6a read reloads the batch at its new version.
    const changed = (
      await runtime.query('SELECT * FROM cc.begin_job_detail_load($1,$2)', [
        domain.customerId,
        batch.jobId,
      ])
    ).rows;
    assert.ok(
      changed.some(
        (entry) =>
          Number(entry.batch) === 0 && Number(entry.result_version) === 2,
      ),
      'the loader reloads the reconciled batch',
    );
  },
);

test(
  'an answer failure keeps the item unknown, and a later claim settles it',
  { timeout: 180_000 },
  async () => {
    const [device] = seeded
      .filter((entry) => entry.status === 'ACTIVE')
      .slice(2, 3);
    await setLocation(device.deviceId, 'Room 12');
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device.deviceId, requestedValue: 'Room 12' },
    ]);
    await mock.control('POST', `/domains/${domain.customerId}/faults`, {
      kind: 'status',
      method: 'directory.chromeosdevices.get',
      status: 400,
      reason: 'invalid',
      count: 1,
    });
    try {
      const answer = await reconcile().run(
        bodyOf(batch.jobId, batch.attempt),
        AbortSignal.timeout(120_000),
      );
      assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 0 });
      const row = await one(
        `SELECT result_version,result_artifact_id,unknown FROM cc.job_batches
         WHERE job_id=$1 AND batch=0`,
        [batch.jobId],
      );
      assert.equal(row.result_version, 2);
      assert.equal(row.unknown, 1);
      const version = await readArtifact(row.result_artifact_id);
      assert.equal(version.items[0].outcome, 'unknown');
      assert.equal(version.items[0].reason, 'verification-failed');
    } finally {
      await mock.control('DELETE', `/domains/${domain.customerId}/faults`);
    }
    // A second claim reads the unknown item again and settles it.
    const attempt = randomUUID();
    const claimed = await one(
      'SELECT cc.claim_job_batch_verification($1,$2,0,2,$3) AS result',
      [domain.customerId, batch.jobId, attempt],
    );
    assert.equal(claimed.result.outcome, 'claimed');
    const answer = await reconcile().run(
      bodyOf(batch.jobId, attempt),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
    const job = await one(
      'SELECT status,succeeded,unknown FROM cc.jobs WHERE job_id=$1',
      [batch.jobId],
    );
    assert.equal(job.status, 'completed');
    assert.equal(job.succeeded, 1);
    assert.equal(job.unknown, 0);
  },
);

test(
  'a quota answer retries inside the wait limits and publishes after the answer resolves',
  { timeout: 180_000 },
  async () => {
    const device = `quota-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    const clock = testClock(() => 0.5);
    const { fake, reader: quotaReader } = fakeReader(
      perKey({
        [device]: [
          quotaAnswer,
          {
            status: 200,
            body: deviceBody(device, { annotatedLocation: 'Room 12' }),
          },
        ],
      }),
      clock,
    );
    const answer = await reconcile({ reader: quotaReader }).run(
      bodyOf(batch.jobId, batch.attempt),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
    assert.ok(
      fake.requests.length >= 2,
      'the GET retried after the quota answer',
    );
    assert.ok(clock.waits.length >= 1, 'the retry waited');
    assert.ok(
      clock.waits[0] <= 60_000,
      `the retry stayed inside quotaMaxWaitSeconds (${clock.waits[0]} ms)`,
    );
  },
);

test(
  'hinted quota waits past 120 seconds renew the lease every 30 seconds and publish',
  { timeout: 180_000 },
  async () => {
    const device = `hinted-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    // One shared clock drives the Google waits and the worker renewal timer. The 120 second hint
    // caps at quotaMaxWaitSeconds, so three waits pass 120 seconds of simulated time.
    const clock = scheduledClock();
    const { fake, reader: quotaReader } = fakeReader(
      perKey({
        [device]: [
          hintedQuotaAnswer,
          hintedQuotaAnswer,
          hintedQuotaAnswer,
          {
            status: 200,
            body: deviceBody(device, { annotatedLocation: 'Room 12' }),
          },
        ],
      }),
      clock,
      () => 0,
    );
    const renewalCalls = [];
    const counted = {
      query: async (sql, values) => {
        if (sql.includes('cc.renew_job_batch_verification'))
          renewalCalls.push(clock.time);
        return database.query(sql, values);
      },
      transaction: (run) => database.transaction(run),
    };
    const answer = await reconcile({
      reader: quotaReader,
      timers: clock,
      database: counted,
    }).run(bodyOf(batch.jobId, batch.attempt), AbortSignal.timeout(120_000));
    assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
    assert.deepEqual(
      clock.waits,
      [60_000, 60_000, 60_000],
      'each hinted wait caps at quotaMaxWaitSeconds',
    );
    assert.ok(
      clock.time >= 180_000,
      `the hinted waits passed 120 seconds (${clock.time} ms)`,
    );
    // The worker asks for a renewal every 30 seconds, and this clock fires each one on time.
    assert.deepEqual(
      clock.intervals,
      [30_000],
      'the renewal cadence is 30 seconds',
    );
    assert.deepEqual(
      clock.fired,
      [30_000, 60_000, 90_000, 120_000, 150_000, 180_000],
    );
    assert.ok(
      renewalCalls.length >= 4,
      `the verify lease renewed during the waits (${renewalCalls.length} renewals)`,
    );
    assert.ok(
      fake.requests.length >= 4,
      'the GET retried after each quota answer',
    );
    const row = await one(
      `SELECT result_version,result_artifact_id,unknown,verify_attempt
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    assert.equal(row.result_version, 2);
    assert.equal(row.unknown, 0);
    assert.equal(row.verify_attempt, null);
    const version = await readArtifact(row.result_artifact_id);
    assert.equal(version.items[0].outcome, 'succeeded');
    assert.equal(version.items[0].verifiedBy, 'read-back');
  },
);

test(
  'a stall past the quota time limit keeps the item unknown with verification-failed',
  { timeout: 180_000 },
  async () => {
    const device = `stall-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    const clock = testClock(() => 0.5);
    const { fake, reader: stallReader } = fakeReader(
      perKey({ [device]: [quotaAnswer] }),
      clock,
    );
    const answer = await reconcile({ reader: stallReader }).run(
      bodyOf(batch.jobId, batch.attempt),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 0 });
    assert.ok(
      clock.time >= 60_000,
      `the stall passed the quota time limit (${clock.time} ms)`,
    );
    assert.ok(fake.requests.length >= 2, 'the GET retried');
    const row = await one(
      'SELECT result_artifact_id,unknown FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [batch.jobId],
    );
    const version = await readArtifact(row.result_artifact_id);
    assert.equal(version.items[0].outcome, 'unknown');
    assert.equal(version.items[0].reason, 'verification-failed');
  },
);

test(
  'the verify lease renews while a read waits, and the publish follows the renewal',
  { timeout: 180_000 },
  async () => {
    const device = `renew-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    const before = await one(
      `SELECT verify_lease_expires_at FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    // A 10 ms renewal tick stands in for the 30-second production tick, so the test exercises the
    // real renewal statement without waiting 30 seconds.
    const timers = {
      setInterval(handler) {
        return setInterval(handler, 10);
      },
      clearInterval(handle) {
        clearInterval(handle);
      },
    };
    let markEntered;
    const entered = new Promise((resolve) => (markEntered = resolve));
    let releaseRead;
    const readGate = new Promise((resolve) => {
      releaseRead = resolve;
    });
    const slowReader = {
      async deviceStates() {
        markEntered();
        await readGate;
        return [
          {
            deviceId: device,
            status: 'found',
            device: deviceBody(device, { annotatedLocation: 'Room 12' }),
          },
        ];
      },
    };
    let markRenewed;
    const renewed = new Promise((resolve) => (markRenewed = resolve));
    // The renewal statement runs through this database port; the test waits for it instead of
    // a fixed delay.
    const counted = {
      async query(sql, values) {
        const answer = await database.query(sql, values);
        if (sql.includes('cc.renew_job_batch_verification')) markRenewed();
        return answer;
      },
      transaction: (run) => database.transaction(run),
    };
    const running = reconcile({
      database: counted,
      reader: slowReader,
      timers,
    }).run(bodyOf(batch.jobId, batch.attempt), AbortSignal.timeout(120_000));
    try {
      // Read the lease while the read still waits: the renewal statement must extend it.
      await entered;
      await withBound(
        renewed,
        5_000,
        'the renewal statement did not run within 5 s while the read waited',
      );
      const during = await one(
        `SELECT verify_lease_expires_at,verify_attempt FROM cc.job_batches
         WHERE job_id=$1 AND batch=0`,
        [batch.jobId],
      );
      assert.equal(during.verify_attempt, batch.attempt);
      assert.ok(
        during.verify_lease_expires_at > before.verify_lease_expires_at,
        'the renewal extended the lease during the wait',
      );
    } finally {
      releaseRead();
    }
    const answer = await running;
    assert.deepEqual(answer, { outcome: 'settled', verified: 1, settled: 1 });
    const row = await one(
      `SELECT verify_lease_expires_at,verify_attempt,result_version FROM cc.job_batches
       WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    assert.equal(row.verify_attempt, null);
    assert.equal(row.result_version, 2);
  },
);

test(
  'a renewal that fails after the final GET publishes nothing',
  { timeout: 180_000 },
  async () => {
    const device = `held-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    const before = await one(
      `SELECT result_version,result_artifact_id,unknown FROM cc.job_batches
       WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    let open;
    const gate = new Promise((resolve) => {
      open = resolve;
    });
    let renewalCalls = 0;
    // The renewal statement waits on the gate, then fails. The SQL lease stays live, so only the
    // local fence answer can stop the publish.
    const held = {
      query: async (sql, values) => {
        if (sql.includes('cc.renew_job_batch_verification')) {
          renewalCalls += 1;
          await gate;
          throw new Error('the renewal statement failed');
        }
        return database.query(sql, values);
      },
      transaction: (run) => database.transaction(run),
    };
    const handlers = [];
    const timers = {
      setInterval(handler, milliseconds) {
        handlers.push({ handler, milliseconds });
        return handlers.length;
      },
      clearInterval() {
        // The handler already fired; the run has no timer to clear.
      },
    };
    const slowReader = {
      async deviceStates() {
        handlers[0].handler();
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Open the gate on the next turn, after this GET returned and the item settled.
        setTimeout(open, 0);
        return [
          {
            deviceId: device,
            status: 'found',
            device: deviceBody(device, { annotatedLocation: 'Room 12' }),
          },
        ];
      },
    };
    const answer = await reconcile({
      reader: slowReader,
      timers,
      database: held,
    }).run(bodyOf(batch.jobId, batch.attempt), AbortSignal.timeout(120_000));
    assert.deepEqual(answer, { outcome: 'attempt-fenced' });
    assert.equal(renewalCalls, 1);
    assert.equal(handlers[0].milliseconds, 30_000);
    const after = await one(
      `SELECT result_version,result_artifact_id,unknown,verify_attempt
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    assert.equal(after.result_version, before.result_version);
    assert.equal(after.result_artifact_id, before.result_artifact_id);
    assert.equal(after.unknown, before.unknown);
    assert.equal(after.verify_attempt, batch.attempt);
    const audit = await one(
      `SELECT count(*)::integer AS count FROM cc.job_audit_files
       WHERE job_id=$1 AND role='reconcile-result'`,
      [batch.jobId],
    );
    assert.equal(audit.count, 0);
    const row = await one(
      `SELECT annotated_location,annotated_location_observed_at FROM cc.devices
       WHERE customer_id=$1 AND device_id=$2`,
      [domain.customerId, device],
    );
    assert.equal(row.annotated_location, null);
    assert.equal(row.annotated_location_observed_at, null);
  },
);

test(
  'a replaced verify attempt publishes nothing and changes no device row',
  { timeout: 180_000 },
  async () => {
    const device = `fenced-${randomUUID().slice(0, 8)}`;
    const batch = await settledBatch(domain.confirmer, [
      { deviceId: device, requestedValue: 'Room 12' },
    ]);
    // A later claim replaces the attempt of the first one. The test writes the replacement
    // attempt directly, so the first attempt is fenced without waiting for its lease to lapse.
    const replacement = randomUUID();
    await migrator.query(
      `UPDATE cc.job_batches SET verify_attempt=$2,
        verify_lease_expires_at=clock_timestamp()+interval '120 seconds'
       WHERE job_id=$1 AND batch=0`,
      [batch.jobId, replacement],
    );
    const before = await one(
      `SELECT result_version,result_artifact_id FROM cc.job_batches
       WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    const answer = await reconcile().run(
      bodyOf(batch.jobId, batch.attempt),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, { outcome: 'superseded' });
    const after = await one(
      `SELECT result_version,result_artifact_id FROM cc.job_batches
       WHERE job_id=$1 AND batch=0`,
      [batch.jobId],
    );
    assert.deepEqual(after, before);
    const audit = await one(
      `SELECT count(*)::integer AS count FROM cc.job_audit_files
       WHERE job_id=$1 AND role='reconcile-result'`,
      [batch.jobId],
    );
    assert.equal(audit.count, 0);
    const row = await one(
      `SELECT annotated_location,annotated_location_observed_at FROM cc.devices
       WHERE customer_id=$1 AND device_id=$2`,
      [domain.customerId, device],
    );
    assert.equal(row.annotated_location, null);
    assert.equal(row.annotated_location_observed_at, null);
  },
);
