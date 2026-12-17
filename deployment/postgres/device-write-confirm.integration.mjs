import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The B9c checks of design section 3 and section 4.1: the production confirmation classes write a
// pipeline job with its batches in one transaction, and the production job service dispatcher
// starts one execution per reserved batch. Every check runs against the integration PostgreSQL
// instance through the runtime role and a real artifact store. No check calls Google.
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

/**
 * The check recorder of one suite. `check` runs one check and records its line. `finish` throws after
 * the caller's cleanup when any check failed, so a failed check fails the caller's run instead of
 * only printing a line. The adjacent device suites throw the same way.
 */
export function createChecks(label) {
  const results = [];
  const failures = [];
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const finish = () => {
    if (failures.length) throw new Error(`${label}: ${failures.join(' | ')}`);
    return results;
  };
  return { check, finish };
}

export async function qualifyDeviceWriteConfirm({
  runtime,
  migrator,
  connect,
  issuer,
}) {
  const [
    { DeviceUpdates },
    { DeviceActions },
    { selectionStorageKey },
    { deviceDescriptor },
    { DeviceWriteConfirm },
    { DevicePreviewFiles, devicePreviewJobId },
    { UserPreviewFiles },
    { JobPlanner },
    { JobStart },
    { JobService },
    { DeviceImportExecute },
    { createJobFileStore },
    { createArtifactStore },
  ] = await Promise.all([
    load('api/src/app/devices/device-updates.ts'),
    load('api/src/app/devices/device-actions.ts'),
    load('api/src/app/entity-kit/entity-selection.ts'),
    load('api/src/app/devices/device-query.ts'),
    load('api/src/app/devices/device-write-confirm.ts'),
    load('api/src/app/devices/device-preview-files.ts'),
    load('api/src/app/users/user-preview-files.ts'),
    load('api/src/app/jobs/job-planner.ts'),
    load('api/src/app/jobs/job-start.ts'),
    load('api/src/app/jobs/job-service.ts'),
    load('api/src/app/devices/device-import-execute.ts'),
    load('libs/job-files/src/index.ts'),
    load('deployment/storage/index.mjs'),
  ]);
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const actor = randomUUID();
  const key = { gridId: 'devices', tabId: 'b9c' };
  const selectionKey = selectionStorageKey(deviceDescriptor, actor, key);
  const selections = new Map();
  const claims = new Map();
  const cache = {
    get: async (name) => selections.get(name) ?? null,
    async addMembers(name, ids) {
      const held = claims.get(name) ?? new Set();
      claims.set(name, held);
      const fresh = ids.filter((id) => !held.has(id));
      for (const id of fresh) held.add(id);
      return fresh;
    },
    async removeMembers(name, ids) {
      const held = claims.get(name);
      if (held) for (const id of ids) held.delete(id);
    },
  };
  const { check, finish } = createChecks(
    'Device write confirmation checks failed',
  );
  const rejects = async (promise, status, reason) => {
    try {
      await promise;
    } catch (error) {
      if (error.getStatus?.() !== status)
        throw new Error(`status ${error.getStatus?.()} instead of ${status}`);
      if (reason && error.getResponse?.().reason !== reason)
        throw new Error(
          `reason ${JSON.stringify(error.getResponse?.())} instead of ${reason}`,
        );
      return error;
    }
    assert.fail(`expected ${status} ${reason ?? ''}`);
  };
  const raw = (additions) =>
    JSON.stringify({
      terms: [],
      groups: [],
      additions,
      exceptions: [],
      changedAt: new Date().toISOString(),
    });
  const insertDevice = async (id, annotated = null) =>
    migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
         annotated_location,status,last_entity_sync)
       VALUES($1,$2,$3,'B9c model',$4,'/B9c School',$5,'ACTIVE',clock_timestamp())
       ON CONFLICT(customer_id,device_id) DO UPDATE SET annotated_location=EXCLUDED.annotated_location,
         status='ACTIVE',last_entity_sync=clock_timestamp()`,
      [customer, id, `SN-${id}`, `AT-${id}`, annotated],
    );
  const grants = [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:status',
    'devices:deprovision',
  ].map((action) => ({
    action,
    scope: { kind: 'district', customerId: customer },
  }));
  const session = {
    identity: {
      id: actor,
      displayName: 'B9c confirmation actor',
      permissions: [],
      permissionVersion: 1,
      grants,
      preferences: {},
    },
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    csrfToken: 'a'.repeat(64),
  };
  const current = { customerId: customer, generation };
  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-b9c-artifacts-'));
  await chmod(artifactDirectory, 0o700);
  const previews = new DevicePreviewFiles(
    new UserPreviewFiles(artifactDirectory),
  );
  const tree = async () =>
    (await readdir(artifactDirectory, { recursive: true })).map(String).sort();
  const targetFile = async (previewId, ordinal = 0) =>
    JSON.parse(
      await readFile(
        join(
          artifactDirectory,
          'previews',
          previewId,
          `targets${ordinal}.json`,
        ),
        'utf8',
      ),
    );
  const storePool = {
    async connect() {
      const client = await connect('cc-app', 'cc-app');
      return {
        query: (text, values) => client.query(text, values),
        release: async () => {
          await client.end().catch(() => undefined);
        },
      };
    },
    async query(text, values) {
      const client = await connect('cc-app', 'cc-app');
      try {
        return await client.query(text, values);
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
  const artifactStore = await createArtifactStore({
    pool: storePool,
    root: artifactDirectory,
    backend: 'local',
  });
  const createdArtifacts = new Set();
  const stagings = [];
  /**
   * A hook that runs before each staging call of one confirmation. The count restarts at each
   * `setStageHook`, so a check names the stage of its own confirmation.
   */
  let stageHook = null;
  let hookStage = 0;
  const setStageHook = (hook) => {
    stageHook = hook;
    hookStage = 0;
  };
  const plannerStorage = {
    async storeJsonStreamWithin(client, source, maxBytes) {
      const index = hookStage++;
      if (stageHook) await stageHook(index);
      const descriptor = await artifactStore.stageStreamWithin(
        client,
        { schemaVersion: 1, maxBytes },
        source,
      );
      stagings.push(descriptor);
      createdArtifacts.add(descriptor.artifactId);
      return descriptor;
    },
    discardStaged: (descriptor) => artifactStore.discardStaged(descriptor),
  };
  const databaseFor = (client) => ({
    connection: { query: (text, values) => client.query(text, values) },
    async transaction(run) {
      await client.query('BEGIN');
      try {
        const result = await run(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
  });
  const database = databaseFor(runtime);
  const planner = new JobPlanner(plannerStorage);
  // Slice 6a: the update and status confirmations start the generic execution workflow through
  // `JobStart`. The double records the start and can fail it, and no flow runs.
  const executionStarts = [];
  let executionStartFails = false;
  // The failing store answers a write fault, so the suite can prove the post-commit 503 of a job
  // whose jobConfig never lands (slice 5 ruling 7).
  let failingStore = false;
  const jobStart = new JobStart({
    database,
    orchestration: {
      startJobExecution: async (input) => {
        if (executionStartFails)
          throw new Error('The orchestration is unavailable.');
        executionStarts.push(input);
        return `kestra-${randomUUID()}`;
      },
    },
    location: artifactDirectory,
    installerBatchConcurrency: null,
    workflows: new Map([
      ['deviceUpdate', 'job_execution'],
      ['deviceStatus', 'job_execution'],
      ['deviceCommand', 'job_execution_poll'],
      ['deviceSync', 'job_execution'],
    ]),
    store: async (location) =>
      failingStore
        ? {
            writeJson: async () => {
              throw new Error('The job store is unavailable.');
            },
          }
        : createJobFileStore({ location }),
  });
  const confirmations = new DeviceWriteConfirm(
    database,
    planner,
    plannerStorage,
    jobStart,
    previews,
  );
  const updates = new DeviceUpdates(database, cache, confirmations, {
    previews,
    jobStart,
  });
  const actions = new DeviceActions(database, cache, confirmations, {
    previews,
    jobStart,
  });
  const starts = [];
  let startFails = false;
  const orchestration = {
    startJobBatch: async (input) => {
      if (startFails) throw new Error('The orchestration is unavailable.');
      starts.push(input);
      return `execution-${randomUUID()}`;
    },
  };
  const jobs = new JobService({
    database,
    cache: {
      get: async () => null,
      set: async () => undefined,
      release: async () => undefined,
      publish: async () => 1,
      increment: async () => 1,
    },
    orchestration,
    storage: {},
    transaction: async () => {
      throw new Error('The dispatcher pass opens no transaction.');
    },
  });
  const filesOf = async (artifactId) =>
    (await readdir(artifactDirectory)).filter((name) =>
      name.startsWith(`${artifactId}.`),
    );
  // Slice 6c: the stateless preview confirms through the derived job ID; no preview row exists.
  const newJobRows = async (previewId) =>
    (
      await migrator.query('SELECT * FROM cc.jobs WHERE job_id=$1', [
        devicePreviewJobId(previewId),
      ])
    ).rows;
  const jobRows = (previewId) => newJobRows(previewId);
  const targetCount = async (previewId) => {
    const summary = await previews.summary(previewId);
    return summary
      ? summary.targetFiles.reduce((count, file) => count + file.count, 0)
      : 0;
  };
  const jobConfigOf = async (jobId) =>
    JSON.parse(
      await readFile(
        join(artifactDirectory, 'jobs', jobId, 'jobConfig.json'),
        'utf8',
      ),
    );
  /**
   * Save one job-settings revision with the batch concurrency that a check needs. Earlier suites
   * leave their own revision, so a check that needs two free batch slots saves its own.
   */
  const ensureConcurrency = async (batchConcurrency) => {
    const revision = Number(
      (
        await migrator.query(
          'SELECT COALESCE(max(revision),0)+1 AS revision FROM cc.job_settings_revisions WHERE customer_id=$1',
          [customer],
        )
      ).rows[0].revision,
    );
    await migrator.query(
      `INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,
         actor_version,correlation_id)
       VALUES($1,$2,$3,$4,$5,1,$6)`,
      [
        randomUUID(),
        customer,
        revision,
        JSON.stringify({
          batchConcurrency,
          jobBatchSize: 500,
          googleBatchLimit: 250,
          quotaTimeLimitSeconds: 900,
          quotaMaxWaitSeconds: 60,
        }),
        actor,
        randomUUID(),
      ],
    );
  };
  /** End every pipeline job of the customer except the named ones, so a pass owns its batch slots. */
  const cancelOtherPipelineJobs = async (keep = []) => {
    await migrator.query(
      `UPDATE cc.jobs SET status='cancelled',cancel_requested_at=clock_timestamp(),
         cancel_requested_by=$2
        WHERE customer_id=$1 AND batch_count IS NOT NULL AND status='running'
          AND NOT (job_id=ANY($3::uuid[]))`,
      [customer, actor, keep],
    );
    await migrator.query(
      `UPDATE cc.job_batches b SET status='cancelled',close_reason='cancelled'
         FROM cc.jobs j
        WHERE j.job_id=b.job_id AND j.customer_id=$1 AND b.status IN ('pending','starting')
          AND NOT (j.job_id=ANY($2::uuid[]))`,
      [customer, keep],
    );
  };
  /** One import plan with its change rows, opened by the validation finish. */
  const importPlan = async (lines) => {
    const created = (
      await database.connection.query(
        `SELECT cc.create_device_import_job($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result`,
        [
          actor,
          1,
          customer,
          'sync-changes',
          'csv',
          'devices.csv',
          2048,
          ['disable'],
          randomUUID(),
        ],
      )
    ).rows[0].result;
    assert.equal(created.outcome, 'created', JSON.stringify(created));
    const jobId = created.receipt.jobId;
    const lease = randomUUID();
    const claimed = (
      await database.connection.query(
        'SELECT cc.claim_device_import_job($1,$2,$3) AS result',
        [customer, jobId, lease],
      )
    ).rows[0].result;
    assert.equal(claimed.outcome, 'claimed', JSON.stringify(claimed));
    const stored = (
      await database.connection.query(
        'SELECT cc.store_device_import_lines($1,$2,$3,$4,$5) AS result',
        [customer, jobId, lease, claimed.attempt, JSON.stringify(lines)],
      )
    ).rows[0].result;
    assert.equal(stored.outcome, 'stored', JSON.stringify(stored));
    const finished = (
      await database.connection.query(
        'SELECT cc.finish_device_import_job($1,$2,$3,$4,$5) AS result',
        [
          customer,
          jobId,
          lease,
          claimed.attempt,
          JSON.stringify({
            rows: lines.length,
            unchanged: 0,
            noChangeNeeded: 0,
            proposed: lines.length,
            rejected: 0,
            candidateRows: lines.length,
            staleDevicesRead: 0,
            oldestObservedAt: null,
          }),
        ],
      )
    ).rows[0].result;
    assert.equal(finished.outcome, 'finished', JSON.stringify(finished));
    const detail = (
      await migrator.query(
        'SELECT plan_id,plan_revision FROM cc.device_import_jobs WHERE job_id=$1',
        [jobId],
      )
    ).rows[0];
    return {
      jobId,
      displayId: created.receipt.displayId,
      planId: detail.plan_id,
      revision: Number(detail.plan_revision),
    };
  };
  /** The items of one batch input file, as the planner staged them. */
  const inputItems = async (jobId) => {
    const artifactId = (
      await migrator.query(
        'SELECT input_artifact_id FROM cc.job_batches WHERE job_id=$1 AND batch=0',
        [jobId],
      )
    ).rows[0].input_artifact_id;
    const chunks = [];
    for await (const chunk of await artifactStore.openRead(artifactId))
      chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString()).items;
  };
  const cleanup = async () => {
    await migrator.query(
      'DELETE FROM cc.job_audit_files WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE requested_by=$1)',
      [actor],
    );
    await migrator.query(
      'DELETE FROM cc.job_batches WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE requested_by=$1)',
      [actor],
    );
    await migrator.query(
      'DELETE FROM cc.device_update_jobs WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE requested_by=$1)',
      [actor],
    );
    await migrator.query(
      'DELETE FROM cc.device_update_previews WHERE created_by=$1',
      [actor],
    );
    await migrator.query('DELETE FROM cc.jobs WHERE requested_by=$1', [actor]);
    await migrator.query('DELETE FROM cc.security_events WHERE actor_id=$1', [
      actor,
    ]);
    await migrator.query(
      'DELETE FROM cc.job_settings_revisions WHERE actor_id=$1',
      [actor],
    );
    await migrator.query(
      'DELETE FROM cc.application_grants WHERE principal_id=$1',
      [actor],
    );
    await migrator.query('DELETE FROM cc.application_principals WHERE id=$1', [
      actor,
    ]);
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'b9c-%'",
      [customer],
    );
    if (createdArtifacts.size)
      await migrator.query(
        'DELETE FROM cc.artifacts WHERE id=ANY($1::text[])',
        [[...createdArtifacts]],
      );
  };
  try {
    await migrator.query('UPDATE cc.google_connection SET active=true');
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [actor, issuer, `b9c-${actor}`, 'B9c confirmation actor'],
    );
    for (const grant of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [actor, grant.action, JSON.stringify(grant.scope)],
      );
    await insertDevice('b9c-a');
    await insertDevice('b9c-b');
    await insertDevice('b9c-c');
    selections.set(selectionKey, raw(['b9c-a', 'b9c-b', 'b9c-c']));

    let preview;
    let receipt;
    await check(
      'B9c an update confirmation creates one accepted deviceUpdate job and starts its execution',
      async () => {
        preview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
          ],
        });
        assert.equal(preview.eligible, 3);
        const beforeStagings = stagings.length;
        const beforeStarts = executionStarts.length;
        const answer = await updates.confirm(
          session,
          current,
          preview.previewId,
          {
            manifestDigest: preview.manifestDigest,
            acknowledged: true,
          },
        );
        receipt = answer.receipt;
        assert.equal(answer.existing, false);
        assert.equal(receipt.status, 'accepted');
        assert.equal(receipt.deviceCount, 3);
        // The receipt counts the targets, because no operation row exists for a job.
        assert.equal(receipt.updateCount, 3);
        const rows = await newJobRows(preview.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].kind, 'device-update');
        assert.equal(rows[0].type, 'deviceUpdate');
        assert.equal(rows[0].workflow, 'job_execution');
        assert.equal(rows[0].status, 'accepted');
        assert.equal(Number(rows[0].target_count), 3);
        assert.equal(rows[0].batch_count, null);
        // Slice 6a writes no old-model row, so nothing but the job and its file hold the plan.
        for (const table of [
          'cc.job_batches',
          'cc.device_update_jobs',
          'cc.job_audit_files',
        ]) {
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM ${table} WHERE job_id=$1`,
                [rows[0].job_id],
              )
            ).rows[0].count,
            0,
            `${table} holds no row of the new model.`,
          );
        }
        // The confirmation stages no artifact. The job file store holds the one jobConfig.
        assert.equal(stagings.length, beforeStagings);
        const config = await jobConfigOf(rows[0].job_id);
        assert.equal(config.type, 'deviceUpdate');
        assert.equal(config.createdBy, actor);
        assert.equal(config.batchSize, 500);
        assert.equal(config.options.roundSize, 250);
        assert.deepEqual(config.data.devices.at(0), {
          'b9c-a': {
            annotatedLocation: { before: null, requested: 'Room 9' },
          },
        });
        // The start takes the job identity only, and it happens once.
        assert.equal(executionStarts.length, beforeStarts + 1);
        assert.equal(executionStarts.at(-1).jobId, rows[0].job_id);
        // The preview keeps its frozen targets.
        assert.equal(await targetCount(preview.previewId), 3);
      },
    );

    await check(
      'B9c a repeated confirmation answers the stored receipt and starts nothing',
      async () => {
        const beforeStagings = stagings.length;
        const beforeStarts = executionStarts.length;
        const answer = await updates.confirm(
          session,
          current,
          preview.previewId,
          {
            manifestDigest: preview.manifestDigest,
            acknowledged: true,
          },
        );
        assert.equal(answer.existing, true);
        assert.equal(answer.receipt.jobId, receipt.jobId);
        assert.equal(stagings.length, beforeStagings);
        // Slice 6a launches once, at the confirmation that creates the job.
        assert.equal(executionStarts.length, beforeStarts);
        assert.equal((await newJobRows(preview.previewId)).length, 1);
      },
    );

    await check(
      'B9c a wrong typed phrase answers 422 and stages no file',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const before = stagings.length;
        const beforeFiles = await tree();
        await rejects(
          actions.confirm(
            session,
            current,
            action.previewId,
            {
              manifestDigest: action.manifestDigest,
              acknowledged: true,
              typedPhrase: 'DEPROVISON',
            },
            ['disable', 'reenable', 'deprovision'],
          ),
          422,
          'phrase-mismatch',
        );
        assert.equal(stagings.length, before);
        assert.deepEqual(
          await tree(),
          beforeFiles,
          'A wrong phrase writes no file.',
        );
        assert.equal((await jobRows(action.previewId)).length, 0);
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c a trimmed Deprovision phrase creates an accepted deviceStatus job',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const beforeStarts = executionStarts.length;
        const answer = await actions.confirm(
          session,
          current,
          action.previewId,
          {
            manifestDigest: action.manifestDigest,
            acknowledged: true,
            typedPhrase: ' DEPROVISION ',
          },
          ['disable', 'reenable', 'deprovision'],
        );
        assert.equal(answer.existing, false);
        assert.equal(answer.receipt.status, 'accepted');
        const rows = await newJobRows(action.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].kind, 'device-status');
        assert.equal(rows[0].type, 'deviceStatus');
        assert.equal(rows[0].workflow, 'job_execution');
        assert.equal(rows[0].status, 'accepted');
        assert.equal(rows[0].action, 'deprovision');
        // The jobConfig names the status change and its reason, and no other value.
        const config = await jobConfigOf(rows[0].job_id);
        assert.equal(config.type, 'deviceStatus');
        assert.deepEqual(config.options, {
          action: 'deprovision',
          deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
          roundSize: 250,
        });
        assert.deepEqual(config.data.devices.at(0), {
          'b9c-a': { status: { before: 'ACTIVE' } },
        });
        assert.equal(executionStarts.length, beforeStarts + 1);
        assert.equal(executionStarts.at(-1).jobId, rows[0].job_id);
        // The preview keeps its frozen targets, as the update path does.
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c an expired preview stages nothing and answers 410 preview-expired',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const original = await previews.summary(action.previewId);
        const targets = await targetFile(action.previewId);
        const expiredId = randomUUID();
        await previews.write(expiredId, targets, {
          ...original,
          previewId: expiredId,
          preparedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        });
        const before = stagings.length;
        await rejects(
          actions.confirm(
            session,
            current,
            expiredId,
            {
              manifestDigest: action.manifestDigest,
              acknowledged: true,
              typedPhrase: 'DEPROVISION',
            },
            ['disable', 'reenable', 'deprovision'],
          ),
          410,
          'preview-expired',
        );
        assert.equal(stagings.length, before);
        assert.equal((await jobRows(expiredId)).length, 0);
      },
    );

    await check(
      'B9c a finish refusal rolls back the plan and discards its files',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        // Slice 6a: the status confirmation writes no plan file, so the access change is injected by a
        // trigger that bumps the principal version when `cc.create_job` inserts the row. The finish
        // check reads the principal row again and refuses, and the transaction rolls the job back.
        await migrator.query(`
          CREATE FUNCTION cc.b9c_bump_actor() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            UPDATE cc.application_principals SET permission_version=permission_version+1
              WHERE id=NEW.requested_by;
            RETURN NEW;
          END $$;
          CREATE TRIGGER b9c_bump_actor AFTER INSERT ON cc.jobs
            FOR EACH ROW EXECUTE FUNCTION cc.b9c_bump_actor();
        `);
        const beforeFiles = await tree();
        try {
          await rejects(
            actions.confirm(
              session,
              current,
              action.previewId,
              {
                manifestDigest: action.manifestDigest,
                acknowledged: true,
                typedPhrase: 'DEPROVISION',
              },
              ['disable', 'reenable', 'deprovision'],
            ),
            409,
            'permission-changed',
          );
        } finally {
          await migrator.query(
            'DROP TRIGGER b9c_bump_actor ON cc.jobs; DROP FUNCTION cc.b9c_bump_actor();',
          );
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=1 WHERE id=$1',
            [actor],
          );
        }
        // The transaction rolled back the job and its link, and it staged no file.
        assert.equal((await newJobRows(action.previewId)).length, 0);
        assert.equal((await jobRows(action.previewId)).length, 0);
        assert.deepEqual(
          await tree(),
          beforeFiles,
          'The refused confirmation writes no job file.',
        );
        // The targets stay, because the finished confirmation never committed.
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'R5: a grant revoked after cc.create_job refuses at the finish check',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        // The trigger holds the confirmation inside `cc.create_job` after the job row insert. A
        // second session then revokes the bulk-action grant and commits, and the finish check must
        // read the committed grant again (review round 1 R5).
        const lockKey = 918273645;
        const grant = (
          await migrator.query(
            'SELECT scope FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [actor, 'devices:bulk-actions'],
          )
        ).rows[0];
        assert.ok(grant, 'the fixture holds the bulk-action grant');
        const holder = await connect('cc-migrator', 'cc-app');
        let released = false;
        const jobsBefore = await readdir(join(artifactDirectory, 'jobs')).catch(
          () => [],
        );
        const beforeStarts = executionStarts.length;
        await holder.query('SELECT pg_advisory_lock($1::bigint)', [lockKey]);
        await migrator.query(`
          CREATE FUNCTION cc.b9c_hold_job_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM pg_advisory_xact_lock(918273645);
            RETURN NEW;
          END $$;
          CREATE TRIGGER b9c_hold_job_insert AFTER INSERT ON cc.jobs
            FOR EACH ROW EXECUTE FUNCTION cc.b9c_hold_job_insert();
        `);
        try {
          // Catch the promise at once, so a failure before the wait is still the assertion.
          const pending = actions
            .confirm(
              session,
              current,
              action.previewId,
              {
                manifestDigest: action.manifestDigest,
                acknowledged: true,
                typedPhrase: 'DEPROVISION',
              },
              ['disable', 'reenable', 'deprovision'],
            )
            .then(
              (value) => ({ value, error: null }),
              (error) => ({ value: null, error }),
            );
          let waiting = 0;
          for (let attempt = 0; attempt < 500 && waiting === 0; attempt += 1) {
            waiting = (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM pg_locks
                  WHERE locktype='advisory' AND objid::bigint=$1::bigint AND NOT granted`,
                [lockKey],
              )
            ).rows[0].count;
            if (waiting === 0)
              await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(
            waiting,
            1,
            'the confirmation waits after cc.create_job',
          );
          // The second session commits the revocation while the confirmation holds its locks.
          await migrator.query(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [actor, 'devices:bulk-actions'],
          );
          await holder.query('SELECT pg_advisory_unlock($1::bigint)', [
            lockKey,
          ]);
          released = true;
          const outcome = await pending;
          assert.equal(outcome.error?.getStatus?.(), 409);
          assert.equal(
            outcome.error?.getResponse?.().reason,
            'permission-changed',
          );
        } finally {
          if (!released)
            await holder
              .query('SELECT pg_advisory_unlock($1::bigint)', [lockKey])
              .catch(() => undefined);
          await holder.end().catch(() => undefined);
          await migrator
            .query(
              'DROP TRIGGER b9c_hold_job_insert ON cc.jobs; DROP FUNCTION cc.b9c_hold_job_insert();',
            )
            .catch(() => undefined);
          await migrator
            .query(
              `INSERT INTO cc.application_grants(principal_id,action,scope)
               VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`,
              [actor, 'devices:bulk-actions', JSON.stringify(grant.scope)],
            )
            .catch(() => undefined);
        }
        // The finish refusal rolled back the job row, the link, the file, and the start.
        assert.equal((await newJobRows(action.previewId)).length, 0);
        assert.equal(
          await targetCount(action.previewId),
          3,
          'the stateless preview keeps its target file',
        );
        assert.equal(executionStarts.length, beforeStarts);
        assert.deepEqual(
          (
            await readdir(join(artifactDirectory, 'jobs')).catch(() => [])
          ).sort(),
          jobsBefore.sort(),
          'the refused confirmation writes no job folder',
        );
      },
    );

    await check(
      'R5: the same wait with a kept grant confirms and starts once',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const lockKey = 918273645;
        const holder = await connect('cc-migrator', 'cc-app');
        let released = false;
        const beforeStarts = executionStarts.length;
        await holder.query('SELECT pg_advisory_lock($1::bigint)', [lockKey]);
        await migrator.query(`
          CREATE FUNCTION cc.b9c_hold_job_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM pg_advisory_xact_lock(918273645);
            RETURN NEW;
          END $$;
          CREATE TRIGGER b9c_hold_job_insert AFTER INSERT ON cc.jobs
            FOR EACH ROW EXECUTE FUNCTION cc.b9c_hold_job_insert();
        `);
        try {
          const pending = actions
            .confirm(
              session,
              current,
              action.previewId,
              {
                manifestDigest: action.manifestDigest,
                acknowledged: true,
                typedPhrase: 'DEPROVISION',
              },
              ['disable', 'reenable', 'deprovision'],
            )
            .then(
              (value) => ({ value, error: null }),
              (error) => ({ value: null, error }),
            );
          let waiting = 0;
          for (let attempt = 0; attempt < 500 && waiting === 0; attempt += 1) {
            waiting = (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM pg_locks
                  WHERE locktype='advisory' AND objid::bigint=$1::bigint AND NOT granted`,
                [lockKey],
              )
            ).rows[0].count;
            if (waiting === 0)
              await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(waiting, 1, 'the control waits after cc.create_job');
          await holder.query('SELECT pg_advisory_unlock($1::bigint)', [
            lockKey,
          ]);
          released = true;
          const outcome = await pending;
          assert.equal(outcome.error, null);
          assert.equal(outcome.value.existing, false);
        } finally {
          if (!released)
            await holder
              .query('SELECT pg_advisory_unlock($1::bigint)', [lockKey])
              .catch(() => undefined);
          await holder.end().catch(() => undefined);
          await migrator
            .query(
              'DROP TRIGGER b9c_hold_job_insert ON cc.jobs; DROP FUNCTION cc.b9c_hold_job_insert();',
            )
            .catch(() => undefined);
        }
        assert.equal((await newJobRows(action.previewId)).length, 1);
        assert.equal(executionStarts.length, beforeStarts + 1);
      },
    );

    await check(
      'B9c a job file failure answers 503 and keeps the row without an execution',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const beforeStarts = executionStarts.length;
        // The faulty store answers after the commit, so the confirmation answers 503 and the job
        // row stays accepted with no execution and no file (slice 5 ruling 7).
        failingStore = true;
        try {
          await rejects(
            actions.confirm(
              session,
              current,
              action.previewId,
              {
                manifestDigest: action.manifestDigest,
                acknowledged: true,
                typedPhrase: 'DEPROVISION',
              },
              ['disable', 'reenable', 'deprovision'],
            ),
            503,
            'job-store-unavailable',
          );
        } finally {
          failingStore = false;
        }
        const rows = await newJobRows(action.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'accepted');
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.job_executions WHERE job_id=$1',
              [rows[0].job_id],
            )
          ).rows[0].count,
          0,
        );
        assert.equal(executionStarts.length, beforeStarts);
        assert.deepEqual(
          (await readdir(join(artifactDirectory, 'jobs'))).filter(
            (name) => name === rows[0].job_id,
          ),
          [],
          'The failed jobConfig write leaves no job folder.',
        );
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c a kept-target confirmation keeps the targets for the caller drop',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        const frozen = await previews.summary(action.previewId);
        assert.ok(frozen);
        let kept = 0;
        await database.transaction(async (client) => {
          const answer = await confirmations.confirmWithin(
            client,
            {
              actorId: actor,
              permissionVersion: 1,
              customerId: customer,
              previewId: action.previewId,
              manifestDigest: action.manifestDigest,
              typedPhrase: 'DEPROVISION',
            },
            frozen,
          );
          assert.equal(answer.existing, false);
          kept = await targetCount(action.previewId);
        });
        assert.equal(kept, 3);
        // Stateless previews keep their target files; no PostgreSQL row holds or drops them.
        assert.equal(await targetCount(action.previewId), 3);
        // The confirmation created its derived job, and the files stay for the caller.
        assert.equal((await newJobRows(action.previewId)).length, 1);
      },
    );

    await check(
      'B9c the dispatcher pass leaves every new-model job alone',
      async () => {
        const job = (await newJobRows(preview.previewId))[0];
        const before = starts.length;
        const beforeStarts = executionStarts.length;
        await jobs.dispatchBatches(customer);
        // A new-model job holds no `cc.job_batches` row, so the pass neither reserves nor starts
        // one, and its row keeps the accepted status (slice 5 ruling 2).
        assert.equal(
          starts.slice(before).filter((input) => input.jobId === job.job_id)
            .length,
          0,
        );
        assert.equal(executionStarts.length, beforeStarts);
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.job_batches WHERE job_id=$1',
              [job.job_id],
            )
          ).rows[0].count,
          0,
        );
        assert.deepEqual(
          (
            await migrator.query(
              'SELECT status,batch_count,batch_size FROM cc.jobs WHERE job_id=$1',
              [job.job_id],
            )
          ).rows[0],
          { status: 'accepted', batch_count: null, batch_size: 500 },
        );
      },
    );

    await check(
      'B9c an update and a status confirmation each start one execution',
      async () => {
        const updatePreview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
          ],
        });
        const before = executionStarts.length;
        const updateAnswer = await updates.confirm(
          session,
          current,
          updatePreview.previewId,
          {
            manifestDigest: updatePreview.manifestDigest,
            acknowledged: true,
          },
        );
        const statusPreview = await actions.preview(
          session,
          current,
          'disable',
          key,
        );
        const statusAnswer = await actions.confirm(
          session,
          current,
          statusPreview.previewId,
          {
            manifestDigest: statusPreview.manifestDigest,
            acknowledged: true,
          },
          ['disable', 'reenable', 'deprovision'],
        );
        assert.equal(executionStarts.length, before + 2);
        for (const answer of [updateAnswer, statusAnswer]) {
          const rows = await newJobRows(
            answer === updateAnswer
              ? updatePreview.previewId
              : statusPreview.previewId,
          );
          assert.equal(rows.length, 1);
          assert.equal(rows[0].job_id, answer.receipt.jobId);
          assert.equal(rows[0].status, 'accepted');
        }
        // Slice 6a launches once per created job, so a repeated confirmation starts nothing.
        const again = await updates.confirm(
          session,
          current,
          updatePreview.previewId,
          {
            manifestDigest: updatePreview.manifestDigest,
            acknowledged: true,
          },
        );
        assert.equal(again.existing, true);
        assert.equal(again.receipt.jobId, updateAnswer.receipt.jobId);
        assert.equal(executionStarts.length, before + 2);
      },
    );

    await check(
      'B9c a failed start answers 503 and leaves the accepted row without an execution',
      async () => {
        const action = await actions.preview(session, current, 'disable', key);
        const before = executionStarts.length;
        // The jobConfig lands before the start, so the row keeps its file and the start retries
        // from the accepted row (slice 5 ruling 7).
        executionStartFails = true;
        try {
          await rejects(
            actions.confirm(
              session,
              current,
              action.previewId,
              { manifestDigest: action.manifestDigest, acknowledged: true },
              ['disable', 'reenable', 'deprovision'],
            ),
            503,
            'orchestration-unavailable',
          );
        } finally {
          executionStartFails = false;
        }
        const rows = await newJobRows(action.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'accepted');
        assert.equal(executionStarts.length, before);
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.job_executions WHERE job_id=$1',
              [rows[0].job_id],
            )
          ).rows[0].count,
          0,
        );
        assert.equal((await jobConfigOf(rows[0].job_id)).type, 'deviceStatus');
      },
    );

    await check(
      'B9c a mixed import Execute links every change to the one import job and starts it',
      async () => {
        // Two free batch slots, and no other pipeline job of the customer in the pass.
        await ensureConcurrency(4);
        await cancelOtherPipelineJobs();
        await migrator.query(
          `UPDATE cc.devices SET notes='old'
            WHERE customer_id=$1 AND device_id IN ('b9c-a','b9c-b')`,
          [customer],
        );
        // One field change and one Disable change for each of two devices.
        const plan = await importPlan([
          {
            kind: 'change',
            sourceRow: 1,
            deviceId: 'b9c-a',
            changeType: 'field',
            field: 'notes',
            mode: 'replace',
            currentValue: 'old',
            newValue: 'new-b9c-a',
          },
          {
            kind: 'change',
            sourceRow: 2,
            deviceId: 'b9c-b',
            changeType: 'field',
            field: 'notes',
            mode: 'replace',
            currentValue: 'old',
            newValue: 'new-b9c-b',
          },
          {
            kind: 'change',
            sourceRow: 3,
            deviceId: 'b9c-a',
            changeType: 'status',
            action: 'disable',
            currentValue: 'ACTIVE',
            newValue: 'DISABLED',
          },
          {
            kind: 'change',
            sourceRow: 4,
            deviceId: 'b9c-b',
            changeType: 'status',
            action: 'disable',
            currentValue: 'ACTIVE',
            newValue: 'DISABLED',
          },
        ]);
        const recorded = [];
        const recorder = {
          query(text, values) {
            recorded.push({ text, values });
            return runtime.query(text, values);
          },
        };
        const execute = new DeviceImportExecute(
          databaseFor(recorder),
          plannerStorage,
          jobs,
          { confirm: confirmations },
        );
        startFails = false;
        const before = starts.length;
        const answer = await execute.execute(
          session,
          current,
          plan.displayId,
          {
            planId: plan.planId,
            planRevision: plan.revision,
            typedPhrase: null,
          },
          randomUUID(),
        );
        assert.deepEqual(
          answer.receipts.map((receipt) => receipt.action),
          ['apply-device-import'],
          'Execute creates one import job (IMP-2 addendum E9).',
        );
        assert.equal(answer.receipts.length, 1);
        assert.match(answer.receipts[0].displayId, /^CHG-/);
        assert.equal(answer.receipts[0].deviceCount, 2);
        const job = answer.receipts[0].jobId;
        // The one batch input file holds one field item and one status item per device, in the
        // order of the link: the device ID, then the field target before the status target.
        const items = await inputItems(job);
        assert.equal(items.length, 4);
        assert.deepEqual(
          items.map(
            (item) => `${item.entityId}:${item.statusAction ?? 'field'}`,
          ),
          ['b9c-a:field', 'b9c-a:disable', 'b9c-b:field', 'b9c-b:disable'],
        );
        const operationOf = new Map(
          items.map((item) => [
            `${item.entityId}\u0000${item.statusAction ?? 'field'}`,
            item.operationNumber,
          ]),
        );
        const changes = (
          await migrator.query(
            `SELECT ordinal,device_id,change_type,field,status_action,linked_job_id,
               operation_number,not_run_reason
              FROM cc.device_import_changes WHERE job_id=$1 ORDER BY ordinal`,
            [plan.jobId],
          )
        ).rows;
        assert.equal(changes.length, 4);
        for (const change of changes) {
          assert.equal(change.not_run_reason, null);
          assert.equal(change.linked_job_id, job);
          assert.equal(
            Number(change.operation_number),
            operationOf.get(
              `${change.device_id}\u0000${change.status_action ?? 'field'}`,
            ),
          );
        }
        const previewIds = (
          await migrator.query(
            `SELECT p.preview_id FROM cc.device_update_previews p
              WHERE p.job_id=$1 ORDER BY p.preview_id`,
            [job],
          )
        ).rows.map((row) => row.preview_id);
        assert.equal(previewIds.length, 2);
        // The link reads the preview targets, so it runs before the plan's one drop. The drop names
        // every preview of the plan.
        const linkAt = recorded.findIndex((call) =>
          call.text.includes('cc.link_device_import_jobs'),
        );
        const drops = recorded.filter((call) =>
          call.text.includes('cc.drop_confirmed_preview_targets'),
        );
        assert.ok(linkAt >= 0, 'The Execute runs the import link.');
        assert.equal(drops.length, 1, 'One drop for the whole plan.');
        assert.ok(
          recorded.indexOf(drops[0]) > linkAt,
          'The link runs before the drop of the preview targets.',
        );
        assert.deepEqual(
          JSON.parse(drops[0].values[0]).slice().sort(),
          previewIds.slice().sort(),
        );
        const detail = (
          await migrator.query(
            'SELECT plan_state,plan_revision FROM cc.device_import_jobs WHERE job_id=$1',
            [plan.jobId],
          )
        ).rows[0];
        assert.equal(detail.plan_state, 'executed');
        assert.equal(Number(detail.plan_revision), plan.revision + 1);
        // The one import job starts at once, under the production batch dispatch.
        const inputs = starts.slice(before);
        assert.equal(inputs.length, 1);
        assert.equal(inputs[0].jobId, job);
        const batch = (
          await migrator.query(
            'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
            [inputs[0].jobId, inputs[0].batch],
          )
        ).rows[0];
        assert.equal(batch.status, 'starting');
        assert.ok(batch.execution_id);
        assert.equal(batch.attempt_id, inputs[0].attemptId);
        const live = (
          await migrator.query(
            `SELECT status,finished_at FROM cc.jobs WHERE job_id=$1`,
            [job],
          )
        ).rows;
        assert.equal(live.length, 1);
        assert.equal(live[0].status, 'running');
        assert.equal(live[0].finished_at, null);
      },
    );
  } finally {
    await migrator
      .query(
        'UPDATE cc.google_connection SET generation=$2 WHERE customer_id=$1',
        [customer, generation],
      )
      .catch(() => undefined);
    await migrator
      .query('UPDATE cc.google_connection SET active=$1', [wasActive])
      .catch(() => undefined);
    await cleanup().catch((error) =>
      process.stderr.write(`cleanup: ${error.message}\n`),
    );
    await artifactStore.close().catch(() => undefined);
    await rm(artifactDirectory, { recursive: true, force: true });
  }
  return finish();
}
