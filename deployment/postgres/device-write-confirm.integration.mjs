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
    { createArtifactStore },
  ] = await Promise.all([
    load('api/src/app/devices/device-updates.ts'),
    load('api/src/app/devices/device-actions.ts'),
    load('api/src/app/devices/device-selection.ts'),
    load('api/src/app/devices/device-write-confirm.ts'),
    load('api/src/app/jobs/job-planner.ts'),
    load('api/src/app/jobs/job-service.ts'),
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
  return results;
}
