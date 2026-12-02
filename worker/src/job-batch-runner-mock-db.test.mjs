/**
 * Runs the job batch runner against a synthetic PostgreSQL and the admin SDK mock. One device
 * status batch settles through the claim, the two result versions, the SQL publication, the
 * EntityCache application, and the batch settlement. The other cases prove that a kind mismatch, a
 * cancelled job, and a stale attempt send nothing.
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
import { JWT, OAuth2Client } from 'google-auth-library';
import pg from 'pg';
import { startMock } from '@campuscommander/admin-sdk-mock';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import {
  GoogleBatchService,
  GoogleConnectionError,
  GoogleDeviceReader,
  validateServiceAccount,
} from '@campus/google-connection';
import {
  fakeGoogle,
  perKey,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  loadMigrations,
  migrate,
  provision,
} from '../../deployment/postgres/index.mjs';
import { createDeviceExportStore } from './device-export-store.ts';
import { JobBatchPoll } from './job-batch-poll.ts';
import { JobBatchRunner } from './job-batch-runner.ts';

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
/** The wait of every transaction for a pool client, in milliseconds. */
const poolWaits = [];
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
const cache = () => ({
  extendMembers: async () => undefined,
  removeMembers: async () => undefined,
  remove: async () => undefined,
  setRecords: async () => undefined,
  increment: async () => undefined,
  publish: async () => undefined,
});

/** The database port of the runner over the runtime pool, as the worker wiring builds it. */
const database = {
  query: (sql, values) => runtime.query(sql, values),
  async transaction(run) {
    const waitStarted = performance.now();
    const client = await runtime.connect();
    poolWaits.push(performance.now() - waitStarted);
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

const runner = () =>
  new JobBatchRunner(database, cipher, store, cache(), reader);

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
     VALUES($1,'job-batch-runner',$2,$2,true) RETURNING id,permission_version`,
    [randomUUID(), `${randomUUID()}@example.org`],
  );
  const confirmer = { id: principal.id, version: principal.permission_version };
  for (const action of [
    'devices:bulk-actions',
    'devices:status',
    'devices:commands',
    'devices:write',
    'devices:deprovision',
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

/** Stage one input file through the store, as the planner does, and record its audit row. */
async function inputArtifact(jobId, items, batch = 0) {
  const staged = await store.stageStream(
    { schemaVersion: 1, maxBytes: 1_000_000 },
    Readable.from([
      Buffer.from(JSON.stringify({ schemaVersion: 1, jobId, batch, items })),
    ]),
  );
  await store.publish(staged);
  // Section 2.6: the planner records the batch input in the audit index (migration 032).
  await migrator.query(
    `INSERT INTO cc.job_audit_files(job_id,role,batch,artifact_id)
     VALUES($1,'batch-input',$2,$3)`,
    [jobId, batch, staged.artifactId],
  );
  return staged.artifactId;
}

/** The pipeline kind of one device action. */
function kindOf(action) {
  return action === 'reboot' ||
    action === 'wipe-users' ||
    action === 'powerwash'
    ? 'device-command'
    : action === 'annotated-location'
      ? 'device-update'
      : 'device-status';
}

/** The item record of one device in one batch input file. */
function itemOf(device, index, action, firstItem = 1) {
  return {
    operationNumber: firstItem + index,
    entityId: device.deviceId,
    serialNumber: device.serialNumber,
    orgUnitPath: device.orgUnitPath,
    fields:
      action === 'annotated-location'
        ? [
            {
              field: 'annotatedLocation',
              baselineValue: device.annotatedLocation ?? '',
              requestedValue: '/B5b measured',
            },
          ]
        : [],
    ...(action === 'annotated-location'
      ? {}
      : {
          baselineValue: device.status ?? 'ACTIVE',
          requestedValue:
            action === 'disable'
              ? 'DISABLED'
              : action === 'reenable'
                ? 'ACTIVE'
                : action === 'deprovision'
                  ? 'DEPROVISIONED'
                  : null,
        }),
  };
}

/** Insert the job, the preview, and the detail row that the batch runner reads. */
async function createJob(
  confirmer,
  action,
  totalItems,
  batchCount,
  deprovisionReason = null,
) {
  const kind = kindOf(action);
  const [label, sequence] = {
    'device-update': ['UPD', 'cc.job_number_upd'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
  }[kind];
  // The one-running index allows one running pipeline job per customer. A failed earlier test
  // leaves its job open, so the fixture closes it before it seeds the next one. Its reserved
  // batches close too, because the reservation counts every starting batch of the customer.
  await migrator.query(
    `UPDATE cc.job_batches SET status='skipped',close_reason='interrupted'
     WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE customer_id=$1) AND
       status IN ('starting','running')`,
    [domain.customerId],
  );
  await migrator.query(
    `UPDATE cc.jobs SET status='failed',finished_at=clock_timestamp()
     WHERE customer_id=$1 AND status='running'`,
    [domain.customerId],
  );
  const jobId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
      generation,target_count,correlation_id,batch_size,batch_count)
     VALUES($1,cc.job_display_id($2,nextval($3)),$4,$5,'devices',
      'running',$6,1,$7,$8,$9,$10)`,
    [
      jobId,
      label,
      sequence,
      domain.customerId,
      kind,
      confirmer.id,
      totalItems,
      randomUUID(),
      Math.min(totalItems, 250),
      batchCount,
    ],
  );
  const previewId = randomUUID();
  await migrator.query(
    `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
      permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
      deprovision_reason,manifest_digest,expires_at)
     VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,1,$5,1,
      $6,$6,0,0,$7,'manifest-digest',clock_timestamp()+interval '1 hour')`,
    [
      previewId,
      domain.customerId,
      confirmer.id,
      confirmer.version,
      action,
      totalItems,
      deprovisionReason,
    ],
  );
  await migrator.query(
    `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
      confirmer_permission_version,delegated_subject,batch_size,batch_count)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      jobId,
      previewId,
      action,
      confirmer.id,
      confirmer.version,
      domain.adminEmail,
      Math.min(totalItems, 250),
      batchCount,
    ],
  );
  return { jobId, kind };
}

/** Stage one pending batch and its devices. */
async function addBatch(jobId, batch, firstItem, devices, action) {
  const items = devices.map((device, index) =>
    itemOf(device, index, action, firstItem),
  );
  const artifactId = await inputArtifact(jobId, items, batch);
  await migrator.query(
    `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status)
     VALUES($1,$2,$3,$4,$5,'pending')`,
    [jobId, batch, firstItem, devices.length, artifactId],
  );
  for (const device of devices)
    await migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
        last_entity_sync)
       VALUES($1,$2,$3,$4,$5,now())
       ON CONFLICT (customer_id,device_id) DO UPDATE SET status=EXCLUDED.status`,
      [
        domain.customerId,
        device.deviceId,
        device.serialNumber,
        device.orgUnitPath,
        device.status ?? 'ACTIVE',
      ],
    );
  return artifactId;
}

/**
 * One running job with one pending batch. The detail row and the preview freeze the action and
 * the confirmer of the job.
 */
async function makeStatusJob(
  devices,
  confirmer,
  action = 'disable',
  deprovisionReason = null,
) {
  const job = await createJob(
    confirmer,
    action,
    devices.length,
    1,
    deprovisionReason,
  );
  const artifactId = await addBatch(job.jobId, 0, 1, devices, action);
  return { ...job, artifactId, itemCount: devices.length };
}

/** One running job with one pending batch per device set, for the concurrency measurement. */
async function makeMultiBatchJob(deviceSets, confirmer, action) {
  const total = deviceSets.reduce((sum, devices) => sum + devices.length, 0);
  const job = await createJob(confirmer, action, total, deviceSets.length);
  let firstItem = 1;
  for (const [batch, devices] of deviceSets.entries()) {
    await addBatch(job.jobId, batch, firstItem, devices, action);
    firstItem += devices.length;
  }
  return job;
}

/** Reserve the pending batch, as the dispatcher does, and answer its attempt. */
async function reserve(jobId) {
  const { rows } = await migrator.query(
    'SELECT cc.reserve_job_batches($1,2) AS result',
    [domain.customerId],
  );
  return rows[0].result.find((entry) => entry.jobId === jobId);
}

const request = (job, reservation, kind = job.kind) => ({
  executionId: `b5b-${randomUUID().slice(0, 8)}`,
  customerId: domain.customerId,
  jobId: job.jobId,
  kind,
  batch: reservation.batch ?? 0,
  attemptId: reservation.attemptId,
  inputArtifactId: job.artifactId ?? reservation.inputArtifactId,
  correlationId: randomUUID(),
});

/** The raw Google resource of one device, without a Campus Commander reader. */
async function rawDevice(deviceId) {
  const auth = new JWT({
    email: credential.serviceAccount.client_email,
    key: credential.serviceAccount.private_key,
    keyId: credential.serviceAccount.private_key_id,
    scopes,
    subject: credential.subject,
  });
  const { data } = await auth.request({
    url: `https://admin.googleapis.com/admin/directory/v1/customer/${encodeURIComponent(domain.customerId)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
    method: 'GET',
    params: { projection: 'FULL' },
    retry: false,
  });
  return data;
}

before(async () => {
  secret = randomUUID() + randomUUID();
  container = `cc-b5b-${randomUUID().slice(0, 8)}`;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--label',
    'campus-commander.test=CC-B5B',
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
  // Three thousand six hundred devices leave three disjoint 1,000-device ACTIVE pools. The
  // measurement sends 3,000 writes per batch, so the domain lifts the minute quota; a quota mile
  // would turn the retries into extra rounds.
  domain = await mock.createDomain(
    {
      tier: 'small',
      seed: 'b5b-runner',
      counts: { devices: 3_600 },
    },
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
  folder = await mkdtemp(join(tmpdir(), 'cc-b5b-artifacts-'));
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
  'a device status batch settles through the SQL publication and the mock',
  { timeout: 180_000 },
  async () => {
    const targets = seeded
      .filter((device) => device.status === 'ACTIVE')
      .slice(0, 2)
      .map((device) => ({
        deviceId: device.deviceId,
        serialNumber: device.serialNumber,
        orgUnitPath: device.orgUnitPath,
        status: device.status,
      }));
    assert.equal(targets.length, 2, 'the mock seeds two ACTIVE devices');
    const job = await makeStatusJob(targets, domain.confirmer);
    const reservation = await reserve(job.jobId);
    assert.equal(reservation.jobId, job.jobId);

    const answer = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, {
      outcome: 'settled',
      failure: null,
      versions: 2,
    });

    const batch = await one(
      'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [job.jobId],
    );
    assert.equal(batch.status, 'settled');
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.result_version, 2);
    assert.notEqual(batch.result_artifact_id, null);

    const result = await one('SELECT * FROM cc.artifacts WHERE id=$1', [
      batch.result_artifact_id,
    ]);
    assert.equal(result.publication_state, 'ready');
    assert.equal(result.active, false);

    for (const target of targets) {
      const row = await one(
        'SELECT status,status_observed_at FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [domain.customerId, target.deviceId],
      );
      assert.equal(row.status, 'DISABLED');
      assert.notEqual(row.status_observed_at, null);
      const overlay = await one(
        `SELECT value,source,job_id FROM cc.device_write_overlays
         WHERE customer_id=$1 AND device_id=$2 AND field='status'`,
        [domain.customerId, target.deviceId],
      );
      assert.equal(overlay.value, 'DISABLED');
      assert.equal(overlay.source, 'write-response');
      assert.equal(overlay.job_id, job.jobId);
      assert.equal((await rawDevice(target.deviceId)).status, 'DISABLED');
    }
    const job_row = await one('SELECT status FROM cc.jobs WHERE job_id=$1', [
      job.jobId,
    ]);
    assert.equal(job_row.status, 'completed');
  },
);

test('a kind mismatch sends nothing', { timeout: 120_000 }, async () => {
  const target = seeded.filter((device) => device.status === 'ACTIVE')[2];
  const job = await makeStatusJob(
    [
      {
        deviceId: target.deviceId,
        serialNumber: target.serialNumber,
        orgUnitPath: target.orgUnitPath,
        status: target.status,
      },
    ],
    domain.confirmer,
  );
  const reservation = await reserve(job.jobId);
  const answer = await runner().run(
    request(job, reservation, 'device-update'),
    AbortSignal.timeout(30_000),
  );
  assert.deepEqual(answer, { outcome: 'input-mismatch' });
  assert.equal((await rawDevice(target.deviceId)).status, 'ACTIVE');
});

test(
  'a cancelled job stops before any round',
  { timeout: 120_000 },
  async () => {
    const target = seeded.filter((device) => device.status === 'ACTIVE')[3];
    const job = await makeStatusJob(
      [
        {
          deviceId: target.deviceId,
          serialNumber: target.serialNumber,
          orgUnitPath: target.orgUnitPath,
          status: target.status,
        },
      ],
      domain.confirmer,
    );
    const reservation = await reserve(job.jobId);
    await migrator.query(
      `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2
       WHERE job_id=$1`,
      [job.jobId, domain.confirmer.id],
    );
    const answer = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(30_000),
    );
    assert.deepEqual(answer, { outcome: 'stopped' });
    assert.equal((await rawDevice(target.deviceId)).status, 'ACTIVE');
  },
);

test('a stale attempt sends nothing', { timeout: 120_000 }, async () => {
  const target = seeded.filter((device) => device.status === 'ACTIVE')[4];
  const job = await makeStatusJob(
    [
      {
        deviceId: target.deviceId,
        serialNumber: target.serialNumber,
        orgUnitPath: target.orgUnitPath,
        status: target.status,
      },
    ],
    domain.confirmer,
  );
  const reservation = await reserve(job.jobId);
  const answer = await runner().run(
    { ...request(job, reservation), attemptId: randomUUID() },
    AbortSignal.timeout(30_000),
  );
  assert.deepEqual(answer, { outcome: 'superseded' });
  assert.equal((await rawDevice(target.deviceId)).status, 'ACTIVE');
});

test(
  'a DISABLED target of a Disable job settles status-conflict on the mock',
  { timeout: 180_000 },
  async () => {
    const active = seeded.filter((device) => device.status === 'ACTIVE')[9];
    const disabled = seeded.find((device) => device.status === 'DISABLED');
    assert.ok(active, 'the mock seeds a tenth ACTIVE device');
    assert.ok(disabled, 'the mock seeds a DISABLED device');
    const job = await makeStatusJob(
      [deviceOf(active), deviceOf(disabled)],
      domain.confirmer,
    );
    const reservation = await reserve(job.jobId);
    const answer = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, {
      outcome: 'settled',
      failure: null,
      versions: 2,
    });
    const batch = await one(
      'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [job.jobId],
    );
    assert.equal(batch.status, 'settled');
    assert.equal(batch.succeeded, 1);
    assert.equal(batch.failed, 1);
    const version = await readVersion(batch.result_artifact_id);
    assert.deepEqual(
      version.items.map((item) => [
        item.operationNumber,
        item.outcome,
        item.reason ?? null,
      ]),
      [
        [1, 'succeeded', null],
        // Google answers one element per device (section 3): code 9 refuses the DISABLED one.
        [2, 'failed', 'status-conflict'],
      ],
    );
    assert.equal(
      version.items[1].googleReason,
      'A device with status DISABLED does not allow this action.',
    );
    // Google keeps the status of the refused device.
    assert.equal((await rawDevice(disabled.deviceId)).status, 'DISABLED');
    assert.equal((await rawDevice(active.deviceId)).status, 'DISABLED');
  },
);

test(
  'a Deprovision job on the mock takes ACTIVE and DISABLED targets and refuses a deprovisioned one',
  { timeout: 180_000 },
  async () => {
    const active = seeded.filter((device) => device.status === 'ACTIVE')[10];
    const disabled = seeded.filter((device) => device.status === 'DISABLED')[0];
    assert.ok(active, 'the mock seeds an eleventh ACTIVE device');
    assert.ok(disabled, 'the mock seeds a DISABLED device');
    const reason = 'DEPROVISION_REASON_RETIRING_DEVICE';
    const first = await makeStatusJob(
      [deviceOf(active), deviceOf(disabled)],
      domain.confirmer,
      'deprovision',
      reason,
    );
    const firstAnswer = await runner().run(
      request(first, await reserve(first.jobId)),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(firstAnswer, {
      outcome: 'settled',
      failure: null,
      versions: 2,
    });
    const firstBatch = await one(
      'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [first.jobId],
    );
    assert.equal(firstBatch.status, 'settled');
    assert.equal(firstBatch.succeeded, 2);
    const firstVersion = await readVersion(firstBatch.result_artifact_id);
    assert.deepEqual(
      firstVersion.items.map((item) => [
        item.operationNumber,
        item.outcome,
        item.reason ?? null,
      ]),
      [
        [1, 'succeeded', null],
        [2, 'succeeded', null],
      ],
      'An ACTIVE and a DISABLED device both accept a Deprovision.',
    );
    // A stored reason proves the job sent one, because the mock refuses a Deprovision without it.
    for (const device of [active, disabled]) {
      const stored = await rawDevice(device.deviceId);
      assert.equal(stored.status, 'DEPROVISIONED', device.deviceId);
      assert.equal(stored.deprovisionReason, reason, device.deviceId);
    }
    // A second job on a device that is now DEPROVISIONED fails with Google's code 9.
    const second = await makeStatusJob(
      [deviceOf(active)],
      domain.confirmer,
      'deprovision',
      reason,
    );
    const secondAnswer = await runner().run(
      request(second, await reserve(second.jobId)),
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(secondAnswer, {
      outcome: 'settled',
      failure: null,
      versions: 2,
    });
    const secondBatch = await one(
      'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [second.jobId],
    );
    assert.equal(secondBatch.failed, 1);
    const secondVersion = await readVersion(secondBatch.result_artifact_id);
    assert.deepEqual(
      secondVersion.items.map((item) => [
        item.outcome,
        item.reason ?? null,
        item.googleReason,
      ]),
      [
        [
          'failed',
          'status-conflict',
          'A device with status DEPROVISIONED does not allow this action.',
        ],
      ],
    );
  },
);

/** Read one published result version from the store and parse it as JSON. */
async function readVersion(artifactId) {
  const chunks = [];
  for await (const chunk of await store.openRead(artifactId))
    chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test(
  'a cancel request committed before the final publication lock cancels the unsent item',
  { timeout: 120_000 },
  async () => {
    const target = seeded.filter((device) => device.status === 'ACTIVE')[6];
    const job = await makeStatusJob(
      [
        {
          deviceId: target.deviceId,
          serialNumber: target.serialNumber,
          orgUnitPath: target.orgUnitPath,
          status: target.status,
        },
      ],
      domain.confirmer,
    );
    const reservation = await reserve(job.jobId);
    let transactions = 0;
    // R5: the failure is already closed as skipped before the final publication. The cancel
    // commits after that close and before the publication takes the job lock, as the final
    // stage did at the reviewed head.
    const cancellingDatabase = {
      query: (sql, values) => database.query(sql, values),
      async transaction(run) {
        transactions += 1;
        if (transactions === 1)
          await migrator.query(
            `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2
             WHERE job_id=$1`,
            [job.jobId, domain.confirmer.id],
          );
        return database.transaction(run);
      },
    };
    const failingReader = {
      patchDevices: (...args) => reader.patchDevices(...args),
      issueDeviceCommands: (...args) => reader.issueDeviceCommands(...args),
      changeDeviceStatus: async () => {
        throw new GoogleConnectionError('network-failure');
      },
      deviceStates: (...args) => reader.deviceStates(...args),
    };
    const answer = await new JobBatchRunner(
      cancellingDatabase,
      cipher,
      store,
      cache(),
      failingReader,
    ).run(request(job, reservation), AbortSignal.timeout(120_000));
    assert.deepEqual(answer, {
      outcome: 'settled',
      failure: null,
      versions: 1,
    });
    const batch = await one(
      `SELECT status,succeeded,failed,unknown,skipped,cancelled,issued,
        result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(batch.status, 'settled');
    assert.equal(batch.cancelled, 1);
    assert.equal(batch.skipped, 0);
    assert.equal(batch.failed, 0);
    assert.equal(batch.unknown, 0);
    assert.equal(batch.issued, 0);
    assert.equal(batch.result_version, 1);
    const version = await readVersion(batch.result_artifact_id);
    assert.deepEqual(
      version.items.map((item) => [item.outcome, item.reason]),
      [['cancelled', 'cancelled']],
    );
    const jobRow = await one(
      'SELECT status,failure,cancel_requested_at FROM cc.jobs WHERE job_id=$1',
      [job.jobId],
    );
    assert.equal(jobRow.status, 'cancelled');
    assert.equal(jobRow.failure, 'network-failure');
    assert.notEqual(jobRow.cancel_requested_at, null);
  },
);

test(
  'an OAuth mint denial records the failure, sends nothing, and stops the sibling claim',
  { timeout: 180_000 },
  async () => {
    const active = seeded.filter((device) => device.status === 'ACTIVE');
    const [first, second] = [7, 8].map((index) => ({
      deviceId: active[index].deviceId,
      serialNumber: active[index].serialNumber,
      orgUnitPath: active[index].orgUnitPath,
      status: active[index].status,
    }));
    const job = await makeMultiBatchJob(
      [[first], [second]],
      domain.confirmer,
      'reboot',
    );
    const { rows } = await migrator.query(
      'SELECT cc.reserve_job_batches($1,2) AS result',
      [domain.customerId],
    );
    const reservations = rows[0].result.filter(
      (entry) => entry.jobId === job.jobId,
    );
    assert.equal(reservations.length, 2);
    const [firstReservation, secondReservation] = reservations;
    assert.equal(firstReservation.batch, 0);
    assert.equal(secondReservation.batch, 1);
    // The mock grants the inventory scope alone. The command call requests the write scope, so
    // the token endpoint refuses the mint before any multipart request.
    const key = mock.credential(domain.customerId, [scopes[0]]);
    const inventoryOnly = {
      serviceAccount: validateServiceAccount(key, key.client_id),
      subject: domain.adminEmail,
    };
    const restricted = new JobBatchRunner(
      database,
      { open: () => inventoryOnly },
      store,
      cache(),
      reader,
    );
    const originalRequest = OAuth2Client.prototype.request;
    const multipart = [];
    OAuth2Client.prototype.request = function (options) {
      if (String(options?.url ?? '').includes('/batch/'))
        multipart.push(options.url);
      return originalRequest.call(this, options);
    };
    let answer;
    try {
      answer = await restricted.run(
        request(job, firstReservation),
        AbortSignal.timeout(120_000),
      );
    } finally {
      OAuth2Client.prototype.request = originalRequest;
    }
    assert.deepEqual(answer, {
      outcome: 'settled',
      failure: 'delegation-not-authorized',
      versions: 1,
    });
    assert.deepEqual(multipart, [], 'no multipart request leaves the worker');
    const batch = await one(
      `SELECT status,skipped,issued,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(batch.status, 'settled');
    assert.equal(batch.skipped, 1);
    assert.equal(batch.issued, 0);
    const version = await readVersion(batch.result_artifact_id);
    assert.deepEqual(
      version.items.map((item) => [item.outcome, item.reason]),
      [['skipped', 'delegation-not-authorized']],
    );
    const jobRow = await one(
      'SELECT status,failure FROM cc.jobs WHERE job_id=$1',
      [job.jobId],
    );
    assert.equal(jobRow.status, 'running');
    assert.equal(jobRow.failure, 'delegation-not-authorized');
    const detail = await one(
      'SELECT scope_failure,scope_observations FROM cc.device_update_jobs WHERE job_id=$1',
      [job.jobId],
    );
    assert.equal(detail.scope_failure, 'delegation-not-authorized');
    assert.equal(detail.scope_observations, 1);
    // The next batch of the stopped job claims nothing and sends nothing.
    const sibling = await restricted.run(
      request(job, secondReservation),
      AbortSignal.timeout(30_000),
    );
    assert.deepEqual(sibling, { outcome: 'stopped' });
  },
);

test(
  'a reboot batch issues one command and waits for the poll',
  { timeout: 180_000 },
  async () => {
    const target = seeded.filter((device) => device.status === 'ACTIVE')[5];
    const job = await makeStatusJob(
      [
        {
          deviceId: target.deviceId,
          serialNumber: target.serialNumber,
          orgUnitPath: target.orgUnitPath,
          status: target.status,
        },
      ],
      domain.confirmer,
      'reboot',
    );
    const reservation = await reserve(job.jobId);
    const answer = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(60_000),
    );
    assert.equal(answer.outcome, 'awaiting-devices');
    assert.equal(answer.failure, null);

    const batch = await one(
      'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [job.jobId],
    );
    if (process.env.B5B_DEBUG)
      console.error(
        'VERSION',
        JSON.stringify(
          await readVersion(
            (
              await one(
                'SELECT result_artifact_id FROM cc.job_batches WHERE job_id=$1 AND batch=0',
                [job.jobId],
              )
            ).result_artifact_id,
          ),
          null,
          1,
        ),
      );
    assert.equal(batch.status, 'awaiting-devices');
    assert.equal(batch.issued, 1);
    assert.equal(batch.succeeded, 0);
    assert.notEqual(batch.next_poll_at, null);
    assert.notEqual(batch.result_artifact_id, null);
    const firstVersion = batch.result_version;

    const version = await readVersion(batch.result_artifact_id);
    const item = version.items[0];
    assert.equal(item.outcome, 'issued');
    assert.match(item.commandId, /^[0-9]{1,20}$/);
    const pollAfter = Date.parse(item.pollAfter);
    assert.ok(pollAfter > Date.parse(version.items[0].observedAt ?? 0));
    const windowDays =
      (Date.parse(item.pollDeadlineAt) - pollAfter) / 86_400_000;
    assert.ok(
      windowDays > 6.9 && windowDays < 7.1,
      `a reboot watch window is 7 days, saw ${windowDays}`,
    );

    // The issued command is never sent again. A second request for the batch changes nothing.
    const again = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(30_000),
    );
    assert.equal(again.outcome, 'done');
    const settled = await one(
      'SELECT status,result_version,issued FROM cc.job_batches WHERE job_id=$1 AND batch=0',
      [job.jobId],
    );
    assert.equal(settled.status, 'awaiting-devices');
    assert.equal(settled.result_version, firstVersion);
    assert.equal(settled.issued, 1);
  },
);

/** The fields of one seeded mock device that the fixture uses. */
const deviceOf = (device) => ({
  deviceId: device.deviceId,
  serialNumber: device.serialNumber,
  orgUnitPath: device.orgUnitPath,
  status: device.status,
  annotatedLocation: device.annotatedLocation,
});

/** The nearest-rank percentile of a sample. */
function percentile(values, share) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(share * sorted.length) - 1),
  );
  return sorted[index];
}

/**
 * The production runner over the fixture ports with one timing wrapper. `stageStreamWithin` records
 * the bytes and the stage time of each result version. The transaction wrapper records its whole
 * time. The two records of one publish belong to the same version, and the runner publishes one
 * version per transaction, so the samples stay aligned.
 */
function measuredRunner() {
  const samples = [];
  const measuredStore = {
    stageStreamWithin: async (client, manifest, source) => {
      const started = performance.now();
      const descriptor = await store.stageStreamWithin(
        client,
        manifest,
        source,
      );
      samples.push({
        bytes: descriptor.sizeBytes,
        stageMs: performance.now() - started,
        transactionMs: null,
      });
      return descriptor;
    },
    discardStaged: (descriptor) => store.discardStaged(descriptor),
    openRead: (artifactId) => store.openRead(artifactId),
  };
  const measuredDatabase = {
    query: (sql, values) => database.query(sql, values),
    async transaction(run) {
      const started = performance.now();
      const answer = await database.transaction(run);
      const transactionMs = performance.now() - started;
      const sample = samples.at(-1);
      if (sample !== undefined && sample.transactionMs === null)
        sample.transactionMs = transactionMs;
      return answer;
    },
  };
  return {
    runner: new JobBatchRunner(
      measuredDatabase,
      cipher,
      measuredStore,
      cache(),
      reader,
    ),
    samples,
  };
}

/**
 * Run one 1,000-item batch of one kind. Every run publishes four round versions and one final
 * version. The function asserts the committed result and prints the per-round p50/p95 and the file
 * size. `B5B_MEASURE_RUNS` repeats the run for the handoff measurement.
 */
async function measureKind(action, devices) {
  const runs = Number(process.env.B5B_MEASURE_RUNS ?? 1);
  assert.ok(Number.isInteger(runs) && runs >= 1);
  const kind = kindOf(action);
  const rounds = Array.from({ length: 5 }, () => ({
    stage: [],
    transaction: [],
    bytes: 0,
  }));
  for (let run = 0; run < runs; run += 1) {
    // A status run toggles the same devices, so every repeated run has a defined transition.
    const runAction =
      kind === 'device-status' && run % 2 === 1 ? 'reenable' : action;
    const job = await makeStatusJob(devices, domain.confirmer, runAction);
    const reservation = await reserve(job.jobId);
    const measured = measuredRunner();
    const answer = await measured.runner.run(
      request(job, reservation),
      AbortSignal.timeout(900_000),
    );
    assert.equal(
      answer.versions,
      5,
      `${kindOf(action)} published ${answer.versions} versions`,
    );
    assert.equal(
      answer.outcome,
      kindOf(action) === 'device-command' ? 'awaiting-devices' : 'settled',
    );
    assert.equal(
      measured.samples.length,
      5,
      `${kindOf(action)} staged ${measured.samples.length} versions`,
    );
    measured.samples.forEach((sample, index) => {
      assert.ok(
        sample.transactionMs !== null,
        'every stage has its transaction',
      );
      rounds[index].stage.push(sample.stageMs);
      rounds[index].transaction.push(sample.transactionMs);
      rounds[index].bytes = sample.bytes;
    });
    const batch = await one(
      `SELECT status,result_version,succeeded,failed,unknown,skipped,cancelled,issued,
        result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(batch.result_version, 5);
    assert.equal(batch.result_artifact_id === null, false);
    const version = await readVersion(batch.result_artifact_id);
    assert.equal(version.version, 5);
    assert.deepEqual(version.sending, []);
    assert.equal(version.items.length, 1_000);
    if (batch.succeeded !== 1_000 && kind !== 'device-command')
      console.log(
        `MEASURE ${kind} failures ${JSON.stringify(
          version.items
            .filter((item) => item.outcome !== 'succeeded')
            .slice(0, 5),
        )}`,
      );
    if (kind === 'device-command') {
      assert.equal(batch.issued, 1_000);
      assert.equal(batch.status, 'awaiting-devices');
    } else {
      assert.equal(batch.succeeded, 1_000);
      assert.equal(batch.status, 'settled');
    }
  }
  for (const [index, round] of rounds.entries())
    console.log(
      `MEASURE ${kindOf(action)} round ${index + 1} ` +
        `bytes=${round.bytes} ` +
        `stage_p50_ms=${percentile(round.stage, 0.5).toFixed(3)} ` +
        `stage_p95_ms=${percentile(round.stage, 0.95).toFixed(3)} ` +
        `transaction_p50_ms=${percentile(round.transaction, 0.5).toFixed(3)} ` +
        `transaction_p95_ms=${percentile(round.transaction, 0.95).toFixed(3)}`,
    );
  return rounds;
}

test(
  'a 1,000-item update batch publishes four round versions and one final version',
  { timeout: 900_000 },
  async () => {
    const devices = seeded
      .filter((device) => device.status === 'ACTIVE')
      .slice(0, 1_000)
      .map(deviceOf);
    const rounds = await measureKind('annotated-location', devices);
    assert.deepEqual(
      rounds.map((round) => round.bytes > 0),
      [true, true, true, true, true],
    );
    assert.ok(
      rounds[0].bytes < rounds[4].bytes,
      'the final file holds the observations of every round',
    );
  },
);

test(
  'a 1,000-item status batch publishes four round versions and one final version',
  { timeout: 900_000 },
  async () => {
    const devices = seeded
      .filter((device) => device.status === 'ACTIVE')
      .slice(1_000, 2_000)
      .map(deviceOf);
    assert.equal(devices.length, 1_000);
    await measureKind('disable', devices);
  },
);

test(
  'a 1,000-item command batch publishes four round versions and one final version',
  { timeout: 900_000 },
  async () => {
    const devices = seeded
      .filter((device) => device.status === 'ACTIVE')
      .slice(2_000, 3_000)
      .map(deviceOf);
    assert.equal(devices.length, 1_000);
    const rounds = await measureKind('reboot', devices);
    assert.deepEqual(
      rounds.map((round) => round.bytes > 0),
      [true, true, true, true, true],
    );
  },
);

test(
  'four 1,000-item batches in one job settle and the longest pool wait is printed',
  { timeout: 900_000 },
  async () => {
    const active = seeded.filter((device) => device.status === 'ACTIVE');
    const sets = [
      active.slice(0, 1_000),
      active.slice(1_000, 2_000),
      active.slice(2_000, 3_000),
      active.slice(0, 1_000),
    ].map((devices) => devices.map(deviceOf));
    const job = await makeMultiBatchJob(sets, domain.confirmer, 'disable');
    const reservations = [];
    const { rows } = await migrator.query(
      'SELECT cc.reserve_job_batches($1,NULL) AS result',
      [domain.customerId],
    );
    reservations.push(
      ...rows[0].result.filter((entry) => entry.jobId === job.jobId),
    );
    assert.equal(reservations.length, 4);
    const before = poolWaits.length;
    const measured = sets.map(() => measuredRunner());
    const answers = await Promise.all(
      measured.map((entry, index) =>
        entry.runner.run(
          request(job, reservations[index], 'device-status'),
          AbortSignal.timeout(600_000),
        ),
      ),
    );
    for (const answer of answers) assert.equal(answer.outcome, 'settled');
    const waits = poolWaits.slice(before);
    console.log(
      `MEASURE four_batch pool_wait_max_ms=${Math.max(...waits).toFixed(4)} ` +
        `pool_wait_p50_ms=${percentile(waits, 0.5).toFixed(4)} ` +
        `samples=${waits.length}`,
    );
  },
);

test(
  'a batch poll settles every issued command through the mock and the SQL publication',
  { timeout: 300_000 },
  async () => {
    // The command effects land within one scaled second, so the first due poll reads a terminal
    // answer. The poll schedule of the issue version stays on the database clock.
    await mock.control('PUT', '/clock', { scale: 60 });
    const active = seeded.filter((device) => device.status === 'ACTIVE');
    // A device online within the mock's 24-hour window takes the command at once. The last two
    // online devices took part in no earlier case.
    const online = active.filter(
      (device) =>
        device.lastContact !== null &&
        Date.now() - Date.parse(device.lastContact) < 86_400_000,
    );
    const devices = online.slice(-2).map(deviceOf);
    assert.equal(devices.length, 2);
    const job = await makeStatusJob(devices, domain.confirmer, 'reboot');
    const reservation = await reserve(job.jobId);
    const issued = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(120_000),
    );
    assert.equal(
      issued.outcome,
      'awaiting-devices',
      'the issue pass leaves the batch for its polls',
    );
    const before = await one(
      `SELECT status,issued,result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(before.status, 'awaiting-devices');
    assert.equal(before.issued, 2);
    const issuedVersion = await readVersion(before.result_artifact_id);
    assert.equal(issuedVersion.items.length, 2);
    for (const item of issuedVersion.items) {
      assert.equal(item.outcome, 'issued');
      assert.match(String(item.commandId), /^\d+$/);
    }
    // The due call picks the batch and sets the poll attempt. Section 6.6 step 4.
    const dueAt = Math.min(
      ...issuedVersion.items.map((item) => Date.parse(item.pollAfter)),
    );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, dueAt - Date.now()) + 1_500),
    );
    const started = await one('SELECT cc.start_job_batch_polls($1) AS result', [
      domain.customerId,
    ]);
    const picked = started.result.filter((entry) => entry.jobId === job.jobId);
    assert.equal(picked.length, 1, 'the due batch takes one poll lease');
    assert.equal(picked[0].batch, 0);
    const poll = new JobBatchPoll(database, cipher, store, reader);
    const answer = await poll.run(
      {
        executionId: `b5c-${randomUUID().slice(0, 8)}`,
        customerId: domain.customerId,
        jobId: job.jobId,
        batch: 0,
        leaseId: picked[0].pollAttempt,
        correlationId: picked[0].correlationId,
      },
      AbortSignal.timeout(120_000),
    );
    assert.deepEqual(answer, {
      outcome: 'settled',
      polled: 2,
      settled: 2,
    });
    const after = await one(
      `SELECT status,succeeded,failed,issued,result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(after.status, 'settled');
    assert.equal(after.issued, 0);
    assert.equal(after.succeeded + after.failed, 2);
    assert.equal(after.result_version, before.result_version + 1);
    const polledVersion = await readVersion(after.result_artifact_id);
    assert.equal(polledVersion.version, after.result_version);
    assert.equal(polledVersion.attemptId, picked[0].pollAttempt);
    assert.deepEqual(polledVersion.sending, []);
    for (const item of polledVersion.items) {
      assert.ok(
        ['succeeded', 'failed'].includes(item.outcome),
        `the poll settled the item as ${item.outcome}`,
      );
      assert.equal(item.pollCount, 1);
      assert.equal(item.pollAfter, null);
      // The provider decides each command outcome from the seed and the command ID, and earlier
      // cases move the ID. A success carries its execution time; a failure keeps the reason.
      if (item.outcome === 'succeeded') {
        assert.notEqual(item.commandExecutedAt, null);
      } else {
        assert.equal(item.reason, 'command-failed');
        assert.equal(item.commandExecutedAt, null);
      }
    }
    // The terminal status follows the actual outcomes (031:170-174).
    const expectedStatus =
      after.succeeded === 2
        ? 'completed'
        : after.succeeded > 0
          ? 'completed-with-errors'
          : 'failed';
    // The final version enters the audit index, and the fan-in completes the job.
    const audit = await one(
      `SELECT result_version,artifact_id FROM cc.job_audit_files
       WHERE job_id=$1 AND role='batch-result' AND batch=0
       ORDER BY result_version DESC LIMIT 1`,
      [job.jobId],
    );
    assert.equal(audit.result_version, after.result_version);
    assert.equal(audit.artifact_id, after.result_artifact_id);
    assert.equal(
      (await one('SELECT status FROM cc.jobs WHERE job_id=$1', [job.jobId]))
        .status,
      expectedStatus,
    );
    // A poll with a replaced attempt answers superseded and publishes nothing.
    const superseded = await poll.run(
      {
        executionId: `b5c-${randomUUID().slice(0, 8)}`,
        customerId: domain.customerId,
        jobId: job.jobId,
        batch: 0,
        leaseId: randomUUID(),
        correlationId: picked[0].correlationId,
      },
      AbortSignal.timeout(30_000),
    );
    assert.deepEqual(superseded, { outcome: 'superseded' });
    assert.equal(
      (
        await one(
          'SELECT result_version FROM cc.job_batches WHERE job_id=$1 AND batch=0',
          [job.jobId],
        )
      ).result_version,
      after.result_version,
    );
    console.log(
      `MEASURE batch_poll polled=${answer.polled} settled=${answer.settled} ` +
        `version=${after.result_version} succeeded=${after.succeeded} failed=${after.failed}`,
    );
  },
);

/**
 * One command job with one issued device. The issue pass ends `awaiting-devices` with the first
 * result version. An earlier awaiting-devices batch is closed, so the poll picker takes this one.
 */
async function issuedCommandJob() {
  const active = seeded.filter((entry) => entry.status === 'ACTIVE');
  // A fixed slice keeps the case deterministic, and its own command IDs keep it independent.
  const device = active.at(-3);
  assert.ok(device, 'the mock seeds an ACTIVE device for the command');
  await migrator.query(
    `UPDATE cc.job_batches SET status='skipped',close_reason='interrupted'
     WHERE status='awaiting-devices'`,
  );
  const job = await makeStatusJob([device], domain.confirmer, 'reboot');
  const reservation = await reserve(job.jobId);
  const issued = await runner().run(
    request(job, reservation),
    AbortSignal.timeout(120_000),
  );
  assert.equal(issued.outcome, 'awaiting-devices');
  // The issued batch is due at once, so the poll picker takes it under a live lease.
  await migrator.query(
    `UPDATE cc.job_batches SET next_poll_at=clock_timestamp()-interval '1 second'
     WHERE job_id=$1 AND batch=0`,
    [job.jobId],
  );
  const before = await one(
    `SELECT status,issued,result_version,result_artifact_id
     FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
    [job.jobId],
  );
  assert.equal(before.status, 'awaiting-devices');
  assert.equal(before.issued, 1);
  return { job, before };
}

/** Start one poll of a live attempt, through the runtime pool. */
async function startPoll(jobId) {
  const started = await one('SELECT cc.start_job_batch_polls($1) AS result', [
    domain.customerId,
  ]);
  const picked = started.result.filter((entry) => entry.jobId === jobId);
  assert.equal(picked.length, 1, 'the due batch takes one poll lease');
  return picked[0];
}

test(
  'a mock command poll settles an item past its deadline and sends no GET',
  { timeout: 180_000 },
  async () => {
    const { job, before } = await issuedCommandJob();
    const version = await readVersion(before.result_artifact_id);
    const deadline = new Date(Date.now() - 3_600_000).toISOString();
    const rewritten = {
      ...version,
      items: version.items.map((item) => ({
        ...item,
        pollAfter: deadline,
        pollDeadlineAt: deadline,
      })),
    };
    const staged = await store.stageStream(
      { schemaVersion: 1, maxBytes: 1_000_000 },
      Readable.from([Buffer.from(JSON.stringify(rewritten))]),
    );
    await store.publish(staged);
    await migrator.query(
      `UPDATE cc.job_batches
       SET result_artifact_id=$2,next_poll_at=clock_timestamp()-interval '1 second'
       WHERE job_id=$1 AND batch=0`,
      [job.jobId, staged.artifactId],
    );
    const picked = await startPoll(job.jobId);
    let sends = 0;
    const spy = {
      deviceCommands: (...args) => {
        sends += 1;
        return reader.deviceCommands(...args);
      },
    };
    const poll = new JobBatchPoll(database, cipher, store, spy);
    const answer = await poll.run(
      {
        executionId: `b5c-${randomUUID().slice(0, 8)}`,
        customerId: domain.customerId,
        jobId: job.jobId,
        batch: 0,
        leaseId: picked.pollAttempt,
        correlationId: picked.correlationId,
      },
      AbortSignal.timeout(60_000),
    );
    assert.deepEqual(answer, { outcome: 'settled', polled: 0, settled: 1 });
    assert.equal(sends, 0, 'a lapsed deadline needs no Google request');
    const after = await one(
      `SELECT status,unknown,issued,result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(after.status, 'settled');
    assert.equal(after.unknown, 1);
    assert.equal(after.issued, 0);
    assert.equal(after.result_version, before.result_version + 1);
    const settledVersion = await readVersion(after.result_artifact_id);
    assert.equal(settledVersion.attemptId, picked.pollAttempt);
    assert.deepEqual(settledVersion.sending, []);
    assert.equal(settledVersion.items[0].outcome, 'unknown');
    assert.equal(settledVersion.items[0].reason, 'not-observed');
    assert.equal(
      (await one('SELECT status FROM cc.jobs WHERE job_id=$1', [job.jobId]))
        .status,
      'needs-review',
    );
    console.log(
      `MEASURE batch_poll_deadline settled=${answer.settled} version=${after.result_version} unknown=${after.unknown}`,
    );
  },
);

test(
  'a replaced live poll attempt publishes nothing and keeps the version',
  { timeout: 180_000 },
  async () => {
    const { job, before } = await issuedCommandJob();
    const picked = await startPoll(job.jobId);
    // A second pick replaces the attempt while the batch still waits and still holds an issued
    // item. This is a replaced attempt, not an unpollable batch.
    const replacement = randomUUID();
    await migrator.query(
      `UPDATE cc.job_batches
       SET poll_attempt=$2,poll_lease_expires_at=clock_timestamp()+interval '10 minutes'
       WHERE job_id=$1 AND batch=0`,
      [job.jobId, replacement],
    );
    const poll = new JobBatchPoll(database, cipher, store, reader);
    const answer = await poll.run(
      {
        executionId: `b5c-${randomUUID().slice(0, 8)}`,
        customerId: domain.customerId,
        jobId: job.jobId,
        batch: 0,
        leaseId: picked.pollAttempt,
        correlationId: picked.correlationId,
      },
      AbortSignal.timeout(60_000),
    );
    assert.deepEqual(answer, { outcome: 'superseded' });
    const after = await one(
      `SELECT status,issued,result_version,result_artifact_id,poll_attempt
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(after.status, 'awaiting-devices');
    assert.equal(after.issued, 1);
    assert.equal(after.result_version, before.result_version);
    assert.equal(after.result_artifact_id, before.result_artifact_id);
    assert.equal(after.poll_attempt, replacement);
    const version = await readVersion(after.result_artifact_id);
    assert.equal(version.items[0].outcome, 'issued');
    console.log(
      `MEASURE batch_poll_fenced version=${after.result_version} issued=${after.issued}`,
    );
  },
);

/**
 * Rewrite the current result version so its issued items are due and past their deadline. The
 * poll reads the same version number from a new artifact, as the deadline fixture of card B5c.
 */
async function makeOverdue(jobId, artifactId) {
  const version = await readVersion(artifactId);
  const deadline = new Date(Date.now() - 3_600_000).toISOString();
  const rewritten = {
    ...version,
    items: version.items.map((item) => ({
      ...item,
      pollAfter: deadline,
      pollDeadlineAt: deadline,
    })),
  };
  const staged = await store.stageStream(
    { schemaVersion: 1, maxBytes: 1_000_000 },
    Readable.from([Buffer.from(JSON.stringify(rewritten))]),
  );
  await store.publish(staged);
  await migrator.query(
    `UPDATE cc.job_batches
     SET result_artifact_id=$2,next_poll_at=clock_timestamp()-interval '1 second'
     WHERE job_id=$1 AND batch=0`,
    [jobId, staged.artifactId],
  );
}

/** Rewrite the current version so its issued items are due now, with their deadlines unchanged. */
async function makeDue(jobId, artifactId) {
  const version = await readVersion(artifactId);
  const due = new Date(Date.now() - 1_000).toISOString();
  const rewritten = {
    ...version,
    items: version.items.map((item) => ({ ...item, pollAfter: due })),
  };
  const staged = await store.stageStream(
    { schemaVersion: 1, maxBytes: 1_000_000 },
    Readable.from([Buffer.from(JSON.stringify(rewritten))]),
  );
  await store.publish(staged);
  await migrator.query(
    `UPDATE cc.job_batches SET result_artifact_id=$2 WHERE job_id=$1 AND batch=0`,
    [jobId, staged.artifactId],
  );
}

test(
  'a poll without a usable connection settles an overdue item and sends no GET (R4)',
  { timeout: 180_000 },
  async () => {
    // A disconnected connection: the poll fence is its attempt and live lease, not the credential.
    const { job, before } = await issuedCommandJob();
    await makeOverdue(job.jobId, before.result_artifact_id);
    const picked = await startPoll(job.jobId);
    let sends = 0;
    const spy = {
      deviceCommands: (...args) => {
        sends += 1;
        return reader.deviceCommands(...args);
      },
    };
    await migrator.query(
      'UPDATE cc.google_connection SET active=false WHERE customer_id=$1',
      [domain.customerId],
    );
    try {
      const poll = new JobBatchPoll(database, cipher, store, spy);
      const answer = await poll.run(
        {
          executionId: `b5c-${randomUUID().slice(0, 8)}`,
          customerId: domain.customerId,
          jobId: job.jobId,
          batch: 0,
          leaseId: picked.pollAttempt,
          correlationId: picked.correlationId,
        },
        AbortSignal.timeout(60_000),
      );
      assert.deepEqual(answer, { outcome: 'settled', polled: 0, settled: 1 });
      assert.equal(sends, 0, 'no connection means no Google request');
      const after = await one(
        `SELECT status,unknown,issued,result_version,result_artifact_id
         FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
        [job.jobId],
      );
      assert.equal(after.status, 'settled');
      assert.equal(after.unknown, 1);
      assert.equal(after.issued, 0);
      assert.equal(after.result_version, before.result_version + 1);
      const settledVersion = await readVersion(after.result_artifact_id);
      assert.equal(settledVersion.attemptId, picked.pollAttempt);
      assert.equal(settledVersion.items[0].outcome, 'unknown');
      assert.equal(settledVersion.items[0].reason, 'not-observed');
    } finally {
      await migrator.query(
        'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
        [domain.customerId],
      );
    }

    // A replaced generation: a live connection of another generation also answers no material.
    const second = await issuedCommandJob();
    await makeOverdue(second.job.jobId, second.before.result_artifact_id);
    const secondPicked = await startPoll(second.job.jobId);
    const connection = await one(
      'SELECT credential_id,generation FROM cc.google_connection WHERE customer_id=$1',
      [domain.customerId],
    );
    const replacement = await one(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       SELECT gen_random_uuid(),(SELECT max(generation)+1 FROM cc.google_credentials),customer_id,
         envelope,client_id,delegated_subject FROM cc.google_credentials WHERE id=$1
       RETURNING id,generation`,
      [connection.credential_id],
    );
    await migrator.query(
      'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
      [domain.customerId, replacement.id, replacement.generation],
    );
    try {
      const poll = new JobBatchPoll(database, cipher, store, {
        deviceCommands: (...args) => {
          sends += 1;
          return reader.deviceCommands(...args);
        },
      });
      const answer = await poll.run(
        {
          executionId: `b5c-${randomUUID().slice(0, 8)}`,
          customerId: domain.customerId,
          jobId: second.job.jobId,
          batch: 0,
          leaseId: secondPicked.pollAttempt,
          correlationId: secondPicked.correlationId,
        },
        AbortSignal.timeout(60_000),
      );
      assert.deepEqual(answer, { outcome: 'settled', polled: 0, settled: 1 });
      const after = await one(
        `SELECT status,unknown,issued,result_version
         FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
        [second.job.jobId],
      );
      assert.equal(after.status, 'settled');
      assert.equal(after.unknown, 1);
      assert.equal(after.issued, 0);
      assert.equal(after.result_version, second.before.result_version + 1);
    } finally {
      await migrator.query(
        'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
        [domain.customerId, connection.credential_id, connection.generation],
      );
      await migrator.query('DELETE FROM cc.google_credentials WHERE id=$1', [
        replacement.id,
      ]);
    }
    assert.equal(sends, 0, 'no usable connection sent no Google request');
    console.log(`MEASURE batch_poll_no_credential settled=2 sends=${sends}`);
  },
);

test(
  'a poll lease bounds a quota-stalled GET and keeps the resolved sibling (R1)',
  { timeout: 120_000 },
  async () => {
    const active = seeded.filter((device) => device.status === 'ACTIVE');
    const online = active.filter(
      (device) =>
        device.lastContact !== null &&
        Date.now() - Date.parse(device.lastContact) < 86_400_000,
    );
    const devices = online.slice(-2).map(deviceOf);
    assert.equal(devices.length, 2);
    const job = await makeStatusJob(devices, domain.confirmer, 'reboot');
    const reservation = await reserve(job.jobId);
    const issued = await runner().run(
      request(job, reservation),
      AbortSignal.timeout(120_000),
    );
    assert.equal(issued.outcome, 'awaiting-devices');
    const before = await one(
      `SELECT status,issued,result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(before.issued, 2);
    const version = await readVersion(before.result_artifact_id);
    assert.equal(version.items.length, 2);
    const [first, second] = version.items;
    assert.match(String(first.commandId), /^\d+$/);
    assert.match(String(second.commandId), /^\d+$/);
    // The issued schedule waits 15 seconds. Make the items due and the batch due now for the
    // compressed poll.
    await makeDue(job.jobId, before.result_artifact_id);
    await migrator.query(
      `UPDATE cc.job_batches SET next_poll_at=clock_timestamp()-interval '1 second'
       WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    const picked = await startPoll(job.jobId);
    // A ten-second lease compresses the real ten-minute pick lease. The worker ends the GET one
    // publish margin before it, so the captured answer still publishes under the live attempt.
    await migrator.query(
      `UPDATE cc.job_batches SET poll_lease_expires_at=clock_timestamp()+interval '10 seconds'
       WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    const stamp = new Date();
    const replies = perKey({
      [first.commandId]: [
        {
          status: 200,
          body: {
            commandId: first.commandId,
            state: 'EXECUTED_BY_CLIENT',
            issueTime: new Date(stamp.getTime() - 60_000).toISOString(),
            commandExpireTime: new Date(
              stamp.getTime() + 3_600_000,
            ).toISOString(),
            commandResult: {
              result: 'SUCCESS',
              executeTime: stamp.toISOString(),
            },
          },
        },
      ],
      // Every retry of the sibling answers quota until the lease timer aborts the call.
      [second.commandId]: [
        {
          status: 429,
          body: {
            error: {
              code: 429,
              message: 'Rate Limit Exceeded',
              errors: [
                {
                  reason: 'rateLimitExceeded',
                  message: 'Rate Limit Exceeded',
                },
              ],
            },
          },
        },
      ],
    });
    const fake = fakeGoogle((part) => replies(part));
    // The production reader and batch service answer through a transport double only.
    class TransportBatchService extends GoogleBatchService {
      async execute(call) {
        return super.execute({ ...call, getClient: fake.getClient });
      }
    }
    const productionReader = new GoogleDeviceReader({
      batch: new TransportBatchService({ random: () => 0.9 }),
    });
    const poll = new JobBatchPoll(database, cipher, store, productionReader);
    const startedAt = Date.now();
    const answer = await poll.run(
      {
        executionId: `b5c-${randomUUID().slice(0, 8)}`,
        customerId: domain.customerId,
        jobId: job.jobId,
        batch: 0,
        leaseId: picked.pollAttempt,
        correlationId: picked.correlationId,
      },
      AbortSignal.timeout(60_000),
    );
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(answer, {
      outcome: 'awaiting-devices',
      polled: 2,
      settled: 1,
    });
    assert.ok(
      elapsed < 10_000,
      `the GET ended inside the poll lease (${elapsed} ms)`,
    );
    assert.ok(fake.requests.length > 0, 'the transport sent a GET round');
    const after = await one(
      `SELECT status,issued,result_version,result_artifact_id
       FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
      [job.jobId],
    );
    assert.equal(after.status, 'awaiting-devices');
    assert.equal(after.issued, 1);
    assert.equal(after.result_version, before.result_version + 1);
    const polled = await readVersion(after.result_artifact_id);
    assert.equal(polled.attemptId, picked.pollAttempt);
    const resolved = polled.items.find(
      (item) => item.operationNumber === first.operationNumber,
    );
    const stalled = polled.items.find(
      (item) => item.operationNumber === second.operationNumber,
    );
    assert.equal(resolved.outcome, 'succeeded');
    assert.notEqual(resolved.commandExecutedAt, null);
    assert.equal(stalled.outcome, 'issued');
    assert.equal(stalled.pollCount, 1);
    assert.equal(
      polled.items.filter((item) => item.outcome === 'issued').length,
      1,
    );
    console.log(
      `MEASURE batch_poll_lease elapsed_ms=${elapsed} rounds=${fake.requests.length} ` +
        `resolved=${resolved.outcome} sibling=${stalled.outcome}`,
    );
  },
);
