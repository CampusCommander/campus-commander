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
      confirmer_permission_version,delegated_subject)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      jobId,
      previewId,
      action,
      confirmer.id,
      confirmer.version,
      domain.adminEmail,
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
