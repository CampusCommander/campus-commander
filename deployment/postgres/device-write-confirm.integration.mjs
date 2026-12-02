import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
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
    { DeviceWriteConfirm },
    { JobPlanner },
    { JobService },
    { DeviceImportExecute },
    { createArtifactStore },
  ] = await Promise.all([
    load('api/src/app/devices/device-updates.ts'),
    load('api/src/app/devices/device-actions.ts'),
    load('api/src/app/devices/device-selection.ts'),
    load('api/src/app/devices/device-write-confirm.ts'),
    load('api/src/app/jobs/job-planner.ts'),
    load('api/src/app/jobs/job-service.ts'),
    load('api/src/app/devices/device-import-execute.ts'),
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
  const selectionKey = selectionStorageKey(actor, key);
  const selections = new Map();
  const cache = { get: async (name) => selections.get(name) ?? null };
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
  const confirmations = new DeviceWriteConfirm(
    database,
    planner,
    plannerStorage,
  );
  const updates = new DeviceUpdates(database, cache, confirmations);
  const actions = new DeviceActions(database, cache, confirmations);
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
  const jobRows = async (previewId) =>
    (
      await migrator.query(
        `SELECT j.*, u.preview_id, u.manifest_artifact_id
           FROM cc.jobs j JOIN cc.device_update_jobs u ON u.job_id=j.job_id
          WHERE u.preview_id=$1`,
        [previewId],
      )
    ).rows;
  const targetCount = async (previewId) =>
    Number(
      (
        await migrator.query(
          'SELECT count(*) AS count FROM cc.device_update_preview_targets WHERE preview_id=$1',
          [previewId],
        )
      ).rows[0].count,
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
      'B9c an update confirmation creates one running pipeline job with its batches',
      async () => {
        preview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
          ],
        });
        assert.equal(preview.eligible, 3);
        const before = stagings.length;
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
        // The receipt counts the targets, because no operation row exists for a pipeline job.
        assert.equal(receipt.updateCount, 3);
        const rows = await jobRows(preview.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].kind, 'device-update');
        assert.equal(rows[0].status, 'running');
        assert.equal(Number(rows[0].target_count), 3);
        assert.equal(Number(rows[0].batch_count), 1);
        const batches = (
          await migrator.query(
            'SELECT * FROM cc.job_batches WHERE job_id=$1 ORDER BY batch',
            [rows[0].job_id],
          )
        ).rows;
        assert.equal(batches.length, 1);
        assert.equal(batches[0].status, 'pending');
        assert.equal(Number(batches[0].item_count), 3);
        assert.ok(batches[0].input_artifact_id);
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*) AS count FROM cc.job_audit_files WHERE job_id=$1',
              [rows[0].job_id],
            )
          ).rows[0].count,
          '2',
        );
        const manifest = (
          await migrator.query('SELECT * FROM cc.artifacts WHERE id=$1', [
            rows[0].manifest_artifact_id,
          ])
        ).rows[0];
        assert.equal(manifest.publication_state, 'ready');
        assert.equal(Number(manifest.reference_count), 1);
        assert.equal(manifest.job_id, rows[0].job_id);
        // The plan staged one input file and the job manifest.
        assert.equal(stagings.length - before, 2);
        // The planner drops the preview targets last.
        assert.equal(await targetCount(preview.previewId), 0);
      },
    );

    await check(
      'B9c a repeated confirmation answers the stored receipt and stages nothing',
      async () => {
        const before = stagings.length;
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
        assert.equal(stagings.length, before);
        assert.equal((await jobRows(preview.previewId)).length, 1);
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
        assert.equal((await jobRows(action.previewId)).length, 0);
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c a trimmed Deprovision phrase creates a pipeline status job',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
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
        const rows = await jobRows(action.previewId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].kind, 'device-status');
        assert.equal(rows[0].status, 'running');
        assert.equal(await targetCount(action.previewId), 0);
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
        await migrator.query(
          "UPDATE cc.device_update_previews SET expires_at=clock_timestamp()-interval '1 second' WHERE preview_id=$1",
          [action.previewId],
        );
        const before = stagings.length;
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
          410,
          'preview-expired',
        );
        assert.equal(stagings.length, before);
        assert.equal((await jobRows(action.previewId)).length, 0);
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
        const before = stagings.length;
        // The access change commits while the confirmation transaction holds the preview row. The
        // finish check reads the principal row again and refuses.
        setStageHook(async (index) => {
          if (index === 0)
            await migrator.query(
              'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
              [actor],
            );
        });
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
          setStageHook(null);
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=1 WHERE id=$1',
            [actor],
          );
        }
        const staged = stagings.slice(before);
        // The plan staged the batch input and the job manifest before the refusal.
        assert.equal(staged.length, 2);
        // The transaction rolled back every job row, and each staged file left the store.
        assert.equal((await jobRows(action.previewId)).length, 0);
        for (const descriptor of staged) {
          assert.equal(
            (
              await migrator.query(
                'SELECT count(*) AS count FROM cc.artifacts WHERE id=$1',
                [descriptor.artifactId],
              )
            ).rows[0].count,
            '0',
          );
          assert.deepEqual(await filesOf(descriptor.artifactId), []);
        }
        // The targets stay, because the finished confirmation never committed.
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c a storage failure fails the confirmation and discards the files it staged',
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
        setStageHook(async (index) => {
          if (index === 1)
            throw new Error('The artifact store is unavailable.');
        });
        try {
          await assert.rejects(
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
            /artifact store is unavailable/,
          );
        } finally {
          setStageHook(null);
        }
        const staged = stagings.slice(before);
        assert.equal(staged.length, 1);
        assert.equal((await jobRows(action.previewId)).length, 0);
        assert.deepEqual(await filesOf(staged[0].artifactId), []);
        assert.equal(await targetCount(action.previewId), 3);
      },
    );

    await check(
      'B9c a kept-target confirmation leaves the targets for the caller drop',
      async () => {
        const action = await actions.preview(
          session,
          current,
          'deprovision',
          key,
          undefined,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
        let kept = 0;
        await database.transaction(async (client) => {
          await confirmations.confirmWithin(
            client,
            {
              actorId: actor,
              permissionVersion: 1,
              customerId: customer,
              previewId: action.previewId,
              manifestDigest: action.manifestDigest,
              typedPhrase: 'DEPROVISION',
            },
            { keepPreviewTargets: true },
          );
          kept = Number(
            (
              await client.query(
                'SELECT count(*) AS count FROM cc.device_update_preview_targets WHERE preview_id=$1',
                [action.previewId],
              )
            ).rows[0].count,
          );
          await client.query(
            'SELECT cc.drop_confirmed_preview_targets($1::jsonb) AS result',
            [JSON.stringify([action.previewId])],
          );
        });
        assert.equal(kept, 3);
        assert.equal(await targetCount(action.previewId), 0);
        assert.equal((await jobRows(action.previewId)).length, 1);
      },
    );

    let dispatchedJob;
    await check(
      'B9c the dispatcher reserves the planned batch and starts one execution',
      async () => {
        dispatchedJob = (await jobRows(preview.previewId))[0];
        // End every other pipeline job of the customer, so this check owns the free batch slots.
        await migrator.query(
          `UPDATE cc.jobs SET status='cancelled',cancel_requested_at=clock_timestamp(),
             cancel_requested_by=$2
            WHERE customer_id=$1 AND batch_count IS NOT NULL AND status='running' AND job_id<>$3`,
          [customer, actor, dispatchedJob.job_id],
        );
        await migrator.query(
          `UPDATE cc.job_batches b SET status='cancelled',close_reason='cancelled'
             FROM cc.jobs j
            WHERE j.job_id=b.job_id AND j.customer_id=$1 AND b.status IN ('pending','starting')
              AND j.job_id<>$2`,
          [customer, dispatchedJob.job_id],
        );
        startFails = false;
        const before = starts.length;
        const started = await jobs.dispatchBatches(customer);
        assert.ok(started >= 1);
        const startedInputs = starts
          .slice(before)
          .filter((input) => input.jobId === dispatchedJob.job_id);
        assert.equal(startedInputs.length, 1);
        assert.equal(startedInputs[0].kind, 'device-update');
        assert.equal(startedInputs[0].batch, 0);
        assert.equal(
          startedInputs[0].inputArtifactId,
          (
            await migrator.query(
              'SELECT input_artifact_id FROM cc.job_batches WHERE job_id=$1 AND batch=0',
              [dispatchedJob.job_id],
            )
          ).rows[0].input_artifact_id,
        );
        const batch = (
          await migrator.query(
            'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=0',
            [dispatchedJob.job_id],
          )
        ).rows[0];
        assert.equal(batch.status, 'starting');
        assert.ok(batch.execution_id);
        assert.equal(batch.attempt_id, startedInputs[0].attemptId);
        assert.ok(batch.changed_at);
      },
    );

    await check(
      'B9c two live confirmations both reserve a batch in one dispatcher pass',
      async () => {
        // Two free batch slots, and no other pipeline job of the customer in the pass. Both jobs
        // under test stay live, so the pass must reserve one batch of each (J1, J10).
        await ensureConcurrency(4);
        await cancelOtherPipelineJobs();
        const updatePreview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
          ],
        });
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
        startFails = false;
        const before = starts.length;
        const started = await jobs.dispatchBatches(customer);
        const inputs = starts.slice(before);
        const updateInputs = inputs.filter(
          (input) => input.jobId === updateAnswer.receipt.jobId,
        );
        const statusInputs = inputs.filter(
          (input) => input.jobId === statusAnswer.receipt.jobId,
        );
        assert.equal(started, 2, 'One pass reserves both confirmed jobs.');
        assert.equal(updateInputs.length, 1);
        assert.equal(statusInputs.length, 1);
        assert.equal(updateInputs[0].kind, 'device-update');
        assert.equal(statusInputs[0].kind, 'device-status');
        for (const input of [updateInputs[0], statusInputs[0]]) {
          const batch = (
            await migrator.query(
              'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
              [input.jobId, input.batch],
            )
          ).rows[0];
          assert.equal(batch.status, 'starting');
          assert.ok(batch.execution_id);
          assert.equal(batch.attempt_id, input.attemptId);
        }
        // Neither job finished, so both batches held a slot at the same time.
        const live = (
          await migrator.query(
            `SELECT status,finished_at FROM cc.jobs
              WHERE job_id=ANY($1::uuid[]) ORDER BY display_id`,
            [[updateAnswer.receipt.jobId, statusAnswer.receipt.jobId]],
          )
        ).rows;
        assert.equal(live.length, 2);
        for (const row of live) {
          assert.equal(row.status, 'running');
          assert.equal(row.finished_at, null);
        }
      },
    );

    await check(
      'B9c a failed start leaves its batch starting for the recovery pass',
      async () => {
        // End the earlier jobs of this suite, so this check owns the free batch slots.
        await migrator.query(
          `UPDATE cc.jobs SET status='cancelled',cancel_requested_at=clock_timestamp(),
             cancel_requested_by=$2 WHERE requested_by=$1`,
          [actor, actor],
        );
        await migrator.query(
          `UPDATE cc.job_batches b SET status='cancelled',close_reason='cancelled'
             FROM cc.jobs j WHERE j.job_id=b.job_id AND j.requested_by=$1`,
          [actor],
        );
        const action = await actions.preview(session, current, 'disable', key);
        const answer = await actions.confirm(
          session,
          current,
          action.previewId,
          { manifestDigest: action.manifestDigest, acknowledged: true },
          ['disable', 'reenable', 'deprovision'],
        );
        startFails = true;
        let started;
        try {
          started = await jobs.dispatchBatches(customer);
        } finally {
          startFails = false;
        }
        assert.equal(started, 0);
        const batch = (
          await migrator.query('SELECT * FROM cc.job_batches WHERE job_id=$1', [
            answer.receipt.jobId,
          ])
        ).rows[0];
        // The reservation holds the slot. The start deadline returns it to pending (section 4.3).
        assert.equal(batch.status, 'starting');
        assert.equal(batch.execution_id, null);
        assert.ok(batch.start_deadline_at);
        assert.equal(Number(batch.attempt_count), 1);
      },
    );

    await check(
      'B9c a mixed import Execute links each change to its batch input operation and starts both jobs',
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
          ['update-device-annotations', 'disable-devices'],
          'Execute creates the update job first, then the Disable job.',
        );
        const fieldJob = answer.receipts[0].jobId;
        const statusJob = answer.receipts[1].jobId;
        // The stored link of each change holds the operation number of its item in the real batch
        // input file that the planner staged for that job.
        const fieldOperations = new Map(
          (await inputItems(fieldJob)).map((item) => [
            item.entityId,
            item.operationNumber,
          ]),
        );
        const statusOperations = new Map(
          (await inputItems(statusJob)).map((item) => [
            item.entityId,
            item.operationNumber,
          ]),
        );
        assert.deepEqual([...fieldOperations.values()].sort(), [1, 2]);
        assert.deepEqual([...statusOperations.values()].sort(), [1, 2]);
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
          if (change.change_type === 'field') {
            assert.equal(change.linked_job_id, fieldJob);
            assert.equal(
              Number(change.operation_number),
              fieldOperations.get(change.device_id),
            );
          } else {
            assert.equal(change.linked_job_id, statusJob);
            assert.equal(
              Number(change.operation_number),
              statusOperations.get(change.device_id),
            );
          }
        }
        const previewIds = (
          await migrator.query(
            `SELECT p.preview_id FROM cc.device_update_previews p
              JOIN cc.device_update_jobs u ON u.job_id=p.job_id
              WHERE u.import_job_id=$1 ORDER BY p.preview_id`,
            [plan.jobId],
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
        // The status job starts at once. No batch waits for the update job (J1).
        const inputs = starts.slice(before);
        const updateInputs = inputs.filter((input) => input.jobId === fieldJob);
        const statusInputs = inputs.filter(
          (input) => input.jobId === statusJob,
        );
        assert.equal(updateInputs.length, 1);
        assert.equal(statusInputs.length, 1);
        for (const input of [updateInputs[0], statusInputs[0]]) {
          const batch = (
            await migrator.query(
              'SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
              [input.jobId, input.batch],
            )
          ).rows[0];
          assert.equal(batch.status, 'starting');
          assert.ok(batch.execution_id);
          assert.equal(batch.attempt_id, input.attemptId);
        }
        const live = (
          await migrator.query(
            `SELECT status,finished_at FROM cc.jobs WHERE job_id=ANY($1::uuid[])
              ORDER BY display_id`,
            [[fieldJob, statusJob]],
          )
        ).rows;
        assert.equal(live.length, 2);
        for (const row of live) {
          assert.equal(row.status, 'running');
          assert.equal(row.finished_at, null);
        }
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
