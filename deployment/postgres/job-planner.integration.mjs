import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  jobBatchInputFileSchema,
  jobBatchManifestSchema,
} from '@campus/application-contracts';

// The planner checks of card B3: the writer of addendum section 3 step 3, the drop of step 4, the
// planner service, the three file shapes of section 2.5, and the planning budget of section 3.
// Every check reports its own name, like the other integration files. The connection table holds one
// customer, so each check plans at most one running job and removes it before the next one takes
// the running index.
export async function qualifyJobPlanner({ runtime, migrator, connect, close }) {
  const [connection] = (
    await migrator.query(
      'SELECT customer_id,generation,credential_id,active FROM cc.google_connection',
    )
  ).rows;
  // The earlier suites leave the singleton connection in the state of their last check. The claim
  // revalidates it (017 cc.device_update_stop_reason), so this suite activates it and restores the
  // earlier value at the end.
  const connectionActive = connection.active;
  if (connectionActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const customer = connection.customer_id;
  const generation = connection.generation;
  const subject = (
    await migrator.query(
      'SELECT delegated_subject FROM cc.google_credentials WHERE id=$1',
      [connection.credential_id],
    )
  ).rows[0].delegated_subject;
  const results = [];
  const failures = [];
  const jobs = [];
  const previews = [];
  const artifacts = new Set();
  const revisions = [];
  const principals = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  // The real artifact store writes cc.artifacts and the filesystem, as the confirm transaction
  // does. Its own pool is the application role.
  const root = await mkdtemp(join(tmpdir(), 'cc-b3-planner-artifacts-'));
  await chmod(root, 0o700);
  const { createArtifactStore } = await import(
    pathToFileURL(resolve(process.cwd(), 'deployment/storage/index.mjs')).href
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
    root,
    backend: 'local',
  });
  // The storage service exposes one JSON stage over the store's transaction stage.
  const storage = {
    storeJsonStreamWithin: (client, source, maxBytes) =>
      artifactStore.stageStreamWithin(
        client,
        { schemaVersion: 1, maxBytes },
        source,
      ),
  };
  const { JobPlanner, JobPlannerError } = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/jobs/job-planner.ts'))
      .href
  );
  const planner = new JobPlanner(storage);
  const clean = async () => {
    for (const jobId of jobs.splice(0)) {
      await admin(
        'UPDATE cc.device_update_previews SET job_id=NULL WHERE job_id=$1',
        [jobId],
      ).catch(() => undefined);
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]).catch(
        () => undefined,
      );
    }
    for (const previewId of previews.splice(0))
      await admin('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
        previewId,
      ]).catch(() => undefined);
    for (const id of artifacts)
      await admin('DELETE FROM cc.artifacts WHERE id=$1', [id]).catch(
        () => undefined,
      );
    artifacts.clear();
    for (const id of revisions.splice(0))
      await admin('DELETE FROM cc.job_settings_revisions WHERE request_id=$1', [
        id,
      ]).catch(() => undefined);
  };
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejects = async (promise, code) => {
    try {
      await promise;
    } catch (error) {
      if (code !== undefined) assert.equal(error.code, code, error.message);
      return error;
    }
    assert.fail('expected a refusal');
  };
  const makePrincipal = async (grants = []) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-planner',$2,$2,true)`,
      [id, `${randomUUID()}@example.org`],
    );
    principals.push(id);
    for (const action of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          action,
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    const row = await adminRow(
      'SELECT permission_version FROM cc.application_principals WHERE id=$1',
      [id],
    );
    return { id, version: row.permission_version };
  };
  /** One frozen preview. Tests insert the preview rows directly (card acceptance). */
  const makePreview = async ({
    action = 'annotated-location',
    total,
    excluded = 0,
    fields = action === 'annotated-location',
    unchangedRow = true,
    createdBy,
  }) => {
    const previewId = randomUUID();
    const eligible = total - excluded;
    await admin(
      `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
        permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
        conflicts,field_changes,manifest_digest,expires_at)
      VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,$7,$8,$9,0,$10,
        0,$11,$12,clock_timestamp()+interval '1 hour')`,
      [
        previewId,
        customer,
        createdBy.id,
        createdBy.version,
        generation,
        action,
        action === 'annotated-location' ? 3 : 1,
        total,
        eligible,
        excluded,
        fields ? eligible * (unchangedRow ? 3 : 2) : 0,
        'a'.repeat(64),
      ],
    );
    previews.push(previewId);
    await admin(
      `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
        org_unit_path,observed_value,observed_at,disposition,exclusion_reason)
      SELECT $1,g,'device-'||lpad(g::text,6,'0'),'SERIAL-'||g,'/Schools/A','ACTIVE',
        clock_timestamp(),CASE WHEN g<$3 THEN 'excluded' ELSE 'eligible' END,
        CASE WHEN g<$3 THEN 'not-selected' END
      FROM generate_series(0,$2::integer-1) g`,
      [previewId, total, excluded],
    );
    if (action === 'annotated-location')
      await admin(
        `INSERT INTO cc.device_update_changes(preview_id,field,mode,value) VALUES
          ($1,'notes','replace','new note'),($1,'annotatedLocation','replace','new location')`,
        [previewId],
      );
    if (fields) {
      await admin(
        `INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,
          baseline_value,observed_value,disposition)
        SELECT t.preview_id,t.ordinal,f.field,f.requested,f.baseline,NULL,
          CASE WHEN t.disposition='eligible' THEN 'eligible' ELSE 'excluded' END
        FROM cc.device_update_preview_targets t
        CROSS JOIN LATERAL (VALUES ('annotatedLocation','loc-'||t.ordinal,'old-loc'),
          ('notes','note-'||t.ordinal,'old-note')) f(field,requested,baseline)
        WHERE t.preview_id=$1`,
        [previewId],
      );
      if (unchangedRow)
        await admin(
          `INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,
            baseline_value,observed_value,disposition)
          SELECT t.preview_id,t.ordinal,'annotatedUser','user-'||t.ordinal,'old-user',NULL,'unchanged'
          FROM cc.device_update_preview_targets t
          WHERE t.preview_id=$1 AND t.disposition='eligible'`,
          [previewId],
        );
    }
    return { previewId, eligible, total };
  };
  const inputOf = (previewId, confirmer) => ({
    customerId: customer,
    previewId,
    confirmerId: confirmer.id,
    permissionVersion: confirmer.version,
    correlationId: randomUUID(),
  });
  /** Plan inside one application transaction and commit. */
  const planAndCommit = async (input, plannerInstance = planner) => {
    const client = await connect('cc-app', 'cc-app');
    const staged = [];
    try {
      await client.query('BEGIN');
      const plan = await plannerInstance.plan(client, input, { staged });
      await client.query('COMMIT');
      for (const file of plan.files) artifacts.add(file.artifactId);
      return plan;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      for (const file of staged) artifacts.add(file.artifactId);
      throw error;
    } finally {
      await close(client);
    }
  };
  const content = async (artifactId) => {
    const chunks = [];
    for await (const chunk of await artifactStore.openRead(artifactId))
      chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  };
  const document = async (artifactId) => JSON.parse(await content(artifactId));
  const jobRow = (jobId) =>
    adminRow(
      `SELECT status,started_at,finished_at,batch_size,batch_count,target_count,
        target_org_unit_paths,kind,display_id,correlation_id,requested_by,generation
      FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
  const batchRows = (jobId) =>
    admin(
      `SELECT batch,first_item,item_count,input_artifact_id,status FROM cc.job_batches
      WHERE job_id=$1 ORDER BY batch`,
      [jobId],
    );
  const auditRows = (jobId) =>
    admin(
      `SELECT role,batch,result_version,artifact_id FROM cc.job_audit_files
      WHERE job_id=$1 ORDER BY role,batch NULLS FIRST`,
      [jobId],
    );
  const previewRow = (previewId) =>
    adminRow(
      'SELECT job_id,selected,eligible FROM cc.device_update_previews WHERE preview_id=$1',
      [previewId],
    );
  const targetCount = (previewId) =>
    adminRow(
      `SELECT (SELECT count(*)::integer FROM cc.device_update_preview_targets t
          WHERE t.preview_id=$1) AS targets,
        (SELECT count(*)::integer FROM cc.device_update_target_fields f
          WHERE f.preview_id=$1) AS fields`,
      [previewId],
    );
  const confirmer = await makePrincipal([
    'devices:bulk-actions',
    'devices:write',
    'devices:commands',
    'devices:status',
  ]);
  const requester = await makePrincipal([]);

  await check(
    '1,001 eligible targets split into batches of 500 with first items 1, 501, and 1,001',
    async () => {
      const preview = await makePreview({
        total: 1002,
        excluded: 1,
        createdBy: requester,
      });
      const plan = await planAndCommit(inputOf(preview.previewId, confirmer));
      jobs.push(plan.jobId);
      assert.equal(plan.batchCount, 3);
      assert.equal(plan.targetCount, 1001);
      assert.deepEqual(
        plan.batches.map((batch) => batch.firstItem),
        [1, 501, 1001],
      );
      assert.deepEqual(
        plan.batches.map((batch) => batch.itemCount),
        [500, 500, 1],
      );
      const numbers = [];
      const devices = [];
      for (const [index, batch] of plan.batches.entries()) {
        const file = jobBatchInputFileSchema.parse(
          await document(batch.inputArtifactId),
        );
        assert.equal(file.batch, index);
        assert.equal(file.items.length, batch.itemCount);
        for (const item of file.items) {
          numbers.push(item.operationNumber);
          devices.push(item.entityId);
        }
      }
      assert.deepEqual(
        numbers,
        Array.from({ length: 1001 }, (_, index) => index + 1),
      );
      // The excluded first target is absent. The first item is the second target.
      assert.equal(devices[0], 'device-000001');
      assert.equal(devices.includes('device-000000'), false);
      assert.equal(new Set(devices).size, 1001);
    },
  );

  await check(
    'the plan writes the running header, the detail row, the pending batches, and the audit index',
    async () => {
      const preview = await makePreview({ total: 3, createdBy: requester });
      const input = inputOf(preview.previewId, confirmer);
      const plan = await planAndCommit(input);
      jobs.push(plan.jobId);
      const job = await jobRow(plan.jobId);
      assert.equal(job.status, 'running');
      assert.equal(job.started_at, null);
      assert.equal(job.finished_at, null);
      assert.equal(job.batch_size, 500);
      assert.equal(job.batch_count, 1);
      assert.equal(job.target_count, 3);
      assert.deepEqual(job.target_org_unit_paths, ['/Schools/A']);
      assert.equal(job.kind, 'device-update');
      assert.match(job.display_id, /^UPD-\d{3,}$/);
      assert.equal(job.correlation_id, input.correlationId);
      assert.equal(job.requested_by, confirmer.id);
      assert.equal(job.generation, generation);
      const detail = await adminRow(
        `SELECT action,confirmed_by,confirmer_permission_version,delegated_subject,batch_size,
          batch_count,manifest_artifact_id FROM cc.device_update_jobs WHERE job_id=$1`,
        [plan.jobId],
      );
      assert.equal(detail.action, 'annotated-location');
      assert.equal(detail.confirmed_by, confirmer.id);
      assert.equal(detail.confirmer_permission_version, confirmer.version);
      assert.equal(detail.delegated_subject, subject);
      assert.equal(detail.batch_size, 250);
      assert.equal(detail.batch_count, 1);
      assert.equal(detail.manifest_artifact_id, plan.manifestArtifactId);
      assert.deepEqual(await batchRows(plan.jobId), [
        {
          batch: 0,
          first_item: 1,
          item_count: 3,
          input_artifact_id: plan.batches[0].inputArtifactId,
          status: 'pending',
        },
      ]);
      const audit = await auditRows(plan.jobId);
      assert.deepEqual(
        audit.map((row) => [row.role, row.batch, row.result_version]),
        [
          ['batch-input', 0, null],
          ['manifest', null, null],
        ],
      );
      assert.equal(
        audit.find((row) => row.role === 'manifest').artifact_id,
        plan.manifestArtifactId,
      );
      const references = await admin(
        'SELECT id,reference_count,job_id FROM cc.artifacts WHERE id=ANY($1::text[])',
        [[plan.manifestArtifactId, plan.batches[0].inputArtifactId]],
      );
      for (const reference of references) {
        assert.equal(reference.reference_count, 1);
        assert.equal(reference.job_id, plan.jobId);
      }
      assert.equal((await previewRow(preview.previewId)).job_id, plan.jobId);
      const change = await adminRow(
        'SELECT revision::integer AS revision,status_changed FROM cc.job_publications WHERE job_id=$1',
        [plan.jobId],
      );
      assert.equal(change.revision, 2);
      assert.equal(change.status_changed, true);
      const manifest = jobBatchManifestSchema.parse(
        await document(plan.manifestArtifactId),
      );
      assert.equal(manifest.action, 'annotated-location');
      assert.equal(manifest.actionVersion, 3);
      assert.deepEqual(manifest.changes, [
        { field: 'annotatedLocation', mode: 'replace', value: 'new location' },
        { field: 'notes', mode: 'replace', value: 'new note' },
      ]);
      assert.equal(manifest.requester, requester.id);
      assert.equal(manifest.confirmer, confirmer.id);
      assert.equal(manifest.digest, 'a'.repeat(64));
      assert.equal(manifest.batchSize, 500);
      assert.deepEqual(manifest.inputArtifactIds, [
        plan.batches[0].inputArtifactId,
      ]);
    },
  );

  await check(
    'an update item holds only its eligible field rows in contract order',
    async () => {
      const preview = await makePreview({
        total: 4,
        excluded: 1,
        createdBy: requester,
      });
      const plan = await planAndCommit(inputOf(preview.previewId, confirmer));
      jobs.push(plan.jobId);
      const file = jobBatchInputFileSchema.parse(
        await document(plan.batches[0].inputArtifactId),
      );
      assert.equal(file.items.length, 3);
      assert.deepEqual(
        file.items.map((item) => item.entityId),
        ['device-000001', 'device-000002', 'device-000003'],
      );
      for (const item of file.items) {
        assert.deepEqual(
          item.fields.map((field) => field.field),
          ['annotatedLocation', 'notes'],
        );
        assert.equal('baselineValue' in item, false);
        assert.equal('requestedValue' in item, false);
      }
      assert.deepEqual(file.items[0].fields, [
        {
          field: 'annotatedLocation',
          baselineValue: 'old-loc',
          requestedValue: 'loc-1',
        },
        { field: 'notes', baselineValue: 'old-note', requestedValue: 'note-1' },
      ]);
    },
  );

  await check(
    'a command item and a status item hold the values of today operation columns',
    async () => {
      for (const [action, request] of [
        ['reboot', null],
        ['disable', 'DISABLED'],
      ]) {
        const preview = await makePreview({
          action,
          total: 2,
          createdBy: requester,
        });
        const plan = await planAndCommit(inputOf(preview.previewId, confirmer));
        jobs.push(plan.jobId);
        const file = jobBatchInputFileSchema.parse(
          await document(plan.batches[0].inputArtifactId),
        );
        for (const item of file.items) {
          assert.deepEqual(item.fields, []);
          assert.equal(item.baselineValue, 'ACTIVE');
          assert.equal(item.requestedValue, request);
        }
        const manifest = jobBatchManifestSchema.parse(
          await document(plan.manifestArtifactId),
        );
        assert.equal(manifest.action, action);
        assert.equal(manifest.actionVersion, 1);
        assert.deepEqual(manifest.changes, []);
        const job = await jobRow(plan.jobId);
        assert.equal(
          job.kind,
          action === 'reboot' ? 'device-command' : 'device-status',
        );
        assert.match(
          job.display_id,
          action === 'reboot' ? /^CMD-\d{3,}$/ : /^STS-\d{3,}$/,
        );
        await clean();
      }
    },
  );

  await check(
    'the planned job reserves its batches and claims one',
    async () => {
      const preview = await makePreview({ total: 1201, createdBy: requester });
      const plan = await planAndCommit(inputOf(preview.previewId, confirmer));
      jobs.push(plan.jobId);
      assert.equal(plan.batchCount, 3);
      const reserved = await result(
        'SELECT cc.reserve_job_batches($1,$2) AS result',
        [customer, 2],
      );
      assert.equal(reserved.length, 2);
      assert.equal(reserved[0].jobId, plan.jobId);
      assert.equal(reserved[0].batch, 0);
      assert.equal(reserved[1].batch, 1);
      const claimed = await result(
        'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
        [
          customer,
          plan.jobId,
          reserved[0].batch,
          reserved[0].attemptId,
          `execution-${randomUUID()}`,
        ],
      );
      assert.equal(claimed.outcome, 'claimed', JSON.stringify(claimed));
      assert.equal(claimed.inputArtifactId, plan.batches[0].inputArtifactId);
      assert.equal(claimed.batch, 0);
      const batch = await adminRow(
        'SELECT status,attempt_count FROM cc.job_batches WHERE job_id=$1 AND batch=0',
        [plan.jobId],
      );
      assert.equal(batch.status, 'running');
      assert.equal(batch.attempt_count, 1);
      assert.notEqual((await jobRow(plan.jobId)).started_at, null);
    },
  );

  await check(
    'the drop removes every target and field row and keeps the preview counts',
    async () => {
      const preview = await makePreview({ total: 5, createdBy: requester });
      const before = await previewRow(preview.previewId);
      assert.deepEqual(await targetCount(preview.previewId), {
        targets: 5,
        fields: 15,
      });
      const plan = await planAndCommit(inputOf(preview.previewId, confirmer));
      jobs.push(plan.jobId);
      assert.deepEqual(await targetCount(preview.previewId), {
        targets: 0,
        fields: 0,
      });
      const after = await previewRow(preview.previewId);
      assert.equal(after.job_id, plan.jobId);
      assert.equal(after.selected, before.selected);
      assert.equal(after.eligible, before.eligible);
    },
  );

  await check(
    'a listed preview without a job refuses the drop and deletes nothing',
    async () => {
      const confirmed = await makePreview({ total: 2, createdBy: requester });
      const unconfirmed = await makePreview({
        action: 'reboot',
        total: 2,
        createdBy: requester,
      });
      const plan = await planAndCommit(inputOf(confirmed.previewId, confirmer));
      jobs.push(plan.jobId);
      // Put rows back into the confirmed preview, because the plan dropped them.
      await admin(
        `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
          org_unit_path,observed_value,observed_at,disposition,exclusion_reason)
        SELECT $1,10,'device-000010','SERIAL-10','/Schools/A','ACTIVE',clock_timestamp(),
          'eligible',NULL`,
        [confirmed.previewId],
      );
      await admin(
        `INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,
          baseline_value,observed_value,disposition)
        VALUES($1,10,'notes','note','old',NULL,'eligible')`,
        [confirmed.previewId],
      );
      const before = await targetCount(confirmed.previewId);
      await rejects(
        runtime.query(
          'SELECT cc.drop_confirmed_preview_targets($1::jsonb) AS result',
          [JSON.stringify([confirmed.previewId, unconfirmed.previewId])],
        ),
        '22023',
      );
      assert.deepEqual(await targetCount(confirmed.previewId), before);
      assert.deepEqual(await targetCount(unconfirmed.previewId), {
        targets: 2,
        fields: 0,
      });
      // The confirmed preview alone drops.
      assert.equal(
        await result(
          'SELECT cc.drop_confirmed_preview_targets($1::jsonb) AS result',
          [JSON.stringify([confirmed.previewId])],
        ),
        1,
      );
      assert.deepEqual(await targetCount(confirmed.previewId), {
        targets: 0,
        fields: 0,
      });
    },
  );

  await check(
    'the writer refuses a foreign preview, a confirmed preview, an unready file, and a short plan',
    async () => {
      const preview = await makePreview({ total: 2, createdBy: requester });
      const keep = await makePreview({ total: 2, createdBy: requester });
      const client = await connect('cc-app', 'cc-app');
      const stage = async (body) => {
        await client.query('BEGIN');
        const descriptor = await artifactStore.stageStreamWithin(
          client,
          { schemaVersion: 1, maxBytes: 1024 * 1024 },
          (async function* write() {
            yield Buffer.from(`${JSON.stringify(body)}\n`);
          })(),
        );
        await client.query('COMMIT');
        artifacts.add(descriptor.artifactId);
        return descriptor;
      };
      try {
        const manifestFile = await stage({ schemaVersion: 1 });
        const inputFile = await stage({ schemaVersion: 1 });
        const plan = [
          {
            batch: 0,
            firstItem: 1,
            itemCount: 2,
            inputArtifactId: inputFile.artifactId,
          },
        ];
        const write = (overrides = {}) =>
          client.query(
            `SELECT cc.create_job_plan($1::text,$2::uuid,$3::uuid,$4::uuid,$5::integer,$6::uuid,
              $7::text,$8::integer,$9::jsonb) AS result`,
            [
              overrides.customer ?? customer,
              overrides.previewId ?? preview.previewId,
              overrides.jobId ?? randomUUID(),
              confirmer.id,
              overrides.version ?? confirmer.version,
              randomUUID(),
              overrides.manifest ?? manifestFile.artifactId,
              500,
              JSON.stringify(overrides.batches ?? plan),
            ],
          );
        const attempt = async (overrides = {}) => {
          const jobId = overrides.jobId ?? randomUUID();
          await client.query('BEGIN');
          try {
            await write({ ...overrides, jobId });
            await client.query('ROLLBACK');
            assert.fail('expected a refusal');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            if (error.code !== '22023') throw error;
          }
          // A refused call writes no job, no batch, no audit row, and no detail row.
          const leftover = await adminRow(
            `SELECT (SELECT count(*)::integer FROM cc.jobs WHERE job_id=$1) AS jobs,
              (SELECT count(*)::integer FROM cc.job_batches WHERE job_id=$1) AS batches,
              (SELECT count(*)::integer FROM cc.job_audit_files WHERE job_id=$1) AS audit,
              (SELECT count(*)::integer FROM cc.device_update_jobs WHERE job_id=$1) AS details`,
            [jobId],
          );
          assert.deepEqual(leftover, {
            jobs: 0,
            batches: 0,
            audit: 0,
            details: 0,
          });
        };
        await attempt({ customer: 'C0999999' });
        await attempt({ previewId: keep.previewId, version: 0 });
        await attempt({
          batches: [
            {
              batch: 0,
              firstItem: 1,
              itemCount: 1,
              inputArtifactId: inputFile.artifactId,
            },
          ],
        });
        await attempt({
          batches: [
            {
              batch: 0,
              firstItem: 2,
              itemCount: 2,
              inputArtifactId: inputFile.artifactId,
            },
          ],
        });
        const staging = randomUUID();
        await admin(
          `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
            VALUES($1,'local',$2,1,$3)`,
          [staging, `${staging}.staging`, randomUUID()],
        );
        artifacts.add(staging);
        await attempt({ manifest: staging });
        // The same preview plans once. A second plan refuses.
        await client.query('BEGIN');
        const written = (await write()).rows[0].result;
        await client.query('COMMIT');
        jobs.push(written.jobId);
        await attempt();
        // The writer writes the plan rows. The drop is the planner step, so these targets stay.
        assert.deepEqual(await targetCount(preview.previewId), {
          targets: 2,
          fields: 6,
        });
        // The refused calls left the other preview and its rows.
        assert.deepEqual(await targetCount(keep.previewId), {
          targets: 2,
          fields: 6,
        });
      } finally {
        await close(client);
      }
    },
  );

  await check(
    'a storage failure leaves no row and discardStaged removes each staged file',
    async () => {
      const preview = await makePreview({ total: 1001, createdBy: requester });
      let calls = 0;
      const failing = {
        async storeJsonStreamWithin(client, source, maxBytes) {
          calls += 1;
          if (calls === 2)
            throw new Error('The artifact store is unavailable.');
          return storage.storeJsonStreamWithin(client, source, maxBytes);
        },
      };
      const client = await connect('cc-app', 'cc-app');
      const staged = [];
      const before = await adminRow(
        `SELECT (SELECT count(*)::integer FROM cc.jobs) AS jobs,
          (SELECT count(*)::integer FROM cc.job_batches) AS batches,
          (SELECT count(*)::integer FROM cc.job_audit_files) AS audit`,
      );
      try {
        await client.query('BEGIN');
        await assert.rejects(
          new JobPlanner(failing).plan(
            client,
            inputOf(preview.previewId, confirmer),
            { staged },
          ),
          /The artifact store is unavailable\./,
        );
        await client.query('ROLLBACK');
      } finally {
        await close(client);
      }
      assert.equal(staged.length, 1);
      const leftover = await adminRow(
        `SELECT (SELECT count(*)::integer FROM cc.jobs) AS jobs,
          (SELECT count(*)::integer FROM cc.job_batches) AS batches,
          (SELECT count(*)::integer FROM cc.job_audit_files) AS audit,
          (SELECT count(*)::integer FROM cc.artifacts WHERE id=$1) AS artifacts`,
        [staged[0].artifactId],
      );
      assert.deepEqual(leftover, {
        jobs: before.jobs,
        batches: before.batches,
        audit: before.audit,
        artifacts: 0,
      });
      assert.deepEqual(await targetCount(preview.previewId), {
        targets: 1001,
        fields: 3003,
      });
      assert.equal(
        await artifactStore.discardStaged({
          artifactId: staged[0].artifactId,
          attemptId: staged[0].attemptId,
        }),
        true,
      );
      await assert.rejects(artifactStore.openRead(staged[0].artifactId));
    },
  );

  await check(
    'a schema-valid wide update batch passes the input cap through the real store',
    async () => {
      // One batch of 1,000 wide items. The file is above the old 64 MiB cap, so the real store
      // enforces the derived cap rather than a double that ignores maxBytes.
      const requestId = randomUUID();
      const base = (
        await adminRow(
          `SELECT COALESCE(max(revision),0)::integer AS revision
            FROM cc.job_settings_revisions WHERE customer_id=$1`,
          [customer],
        )
      ).revision;
      await admin(
        `INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,
          actor_version,saved_at,correlation_id)
        VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$7)`,
        [
          requestId,
          customer,
          base + 1,
          JSON.stringify({
            batchConcurrency: 4,
            jobBatchSize: 1000,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          }),
          confirmer.id,
          confirmer.version,
          randomUUID(),
        ],
      );
      revisions.push(requestId);
      const previewId = randomUUID();
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          conflicts,field_changes,manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,
          'annotated-location',3,1000,1000,0,0,0,5000,$6,clock_timestamp()+interval '1 hour')`,
        [
          previewId,
          customer,
          requester.id,
          requester.version,
          generation,
          'a'.repeat(64),
        ],
      );
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
          org_unit_path,observed_value,observed_at,disposition,exclusion_reason)
        SELECT $1,g,'device-'||lpad(g::text,6,'0'),'SERIAL-'||g,'/Schools/A','ACTIVE',
          clock_timestamp(),'eligible',NULL
        FROM generate_series(0,999) g`,
        [previewId],
      );
      await admin(
        `INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,
          baseline_value,observed_value,disposition)
        SELECT t.preview_id,t.ordinal,f.field,
          CASE WHEN f.field='orgUnitPath' THEN '/'||repeat('€',4095)
            ELSE repeat('€',f.bound) END,
          CASE WHEN f.field='orgUnitPath' THEN '/'||repeat('€',4095)
            ELSE repeat('€',4096) END,
          NULL,'eligible'
        FROM cc.device_update_preview_targets t
        CROSS JOIN LATERAL (VALUES ('annotatedLocation',200),('annotatedAssetId',256),
          ('annotatedUser',100),('notes',500),('orgUnitPath',4095)) f(field,bound)
        WHERE t.preview_id=$1`,
        [previewId],
      );
      await admin(
        `INSERT INTO cc.device_update_changes(preview_id,field,mode,value) VALUES
          ($1,'notes','replace','new note'),($1,'annotatedLocation','replace','new location')`,
        [previewId],
      );
      const plan = await planAndCommit(inputOf(previewId, confirmer));
      jobs.push(plan.jobId);
      assert.equal(plan.batchSize, 1000);
      assert.equal(plan.batchCount, 1);
      assert.equal(plan.targetCount, 1000);
      assert.equal(plan.batches[0].itemCount, 1000);
      const descriptor = plan.files.find(
        (file) => file.artifactId === plan.batches[0].inputArtifactId,
      );
      assert.ok(
        descriptor.sizeBytes > 64 * 1024 * 1024,
        `input file holds ${descriptor.sizeBytes} bytes`,
      );
      assert.equal((await jobRow(plan.jobId)).batch_size, 1000);
      const file = jobBatchInputFileSchema.parse(
        await document(plan.batches[0].inputArtifactId),
      );
      assert.equal(file.items.length, 1000);
      assert.ok(file.items.every((entry) => entry.fields.length === 5));
    },
  );

  await check(
    'a new jobBatchSize revision applies to the next job and the earlier job keeps its size',
    async () => {
      const saveRevision = async (revision, jobBatchSize) => {
        const requestId = randomUUID();
        await admin(
          `INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,
            actor_version,saved_at,correlation_id)
          VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$7)`,
          [
            requestId,
            customer,
            revision,
            JSON.stringify({
              batchConcurrency: 4,
              jobBatchSize,
              googleBatchLimit: 250,
              quotaTimeLimitSeconds: 900,
              quotaMaxWaitSeconds: 60,
            }),
            confirmer.id,
            confirmer.version,
            randomUUID(),
          ],
        );
        revisions.push(requestId);
      };
      const base = (
        await adminRow(
          `SELECT COALESCE(max(revision),0)::integer AS revision
            FROM cc.job_settings_revisions WHERE customer_id=$1`,
          [customer],
        )
      ).revision;
      await saveRevision(base + 1, 250);
      const firstPreview = await makePreview({
        total: 600,
        createdBy: requester,
      });
      const first = await planAndCommit(
        inputOf(firstPreview.previewId, confirmer),
      );
      jobs.push(first.jobId);
      assert.equal(first.batchSize, 250);
      assert.equal(first.batchCount, 3);
      // The running index allows one device write job per customer until B9. The earlier job is
      // closed here only to free the index; its stored size stays.
      await admin("UPDATE cc.jobs SET status='completed' WHERE job_id=$1", [
        first.jobId,
      ]);
      await saveRevision(base + 2, 100);
      const secondPreview = await makePreview({
        total: 600,
        createdBy: requester,
      });
      const second = await planAndCommit(
        inputOf(secondPreview.previewId, confirmer),
      );
      jobs.push(second.jobId);
      assert.equal(second.batchSize, 100);
      assert.equal(second.batchCount, 6);
      assert.equal((await jobRow(first.jobId)).batch_size, 250);
      assert.equal((await jobRow(first.jobId)).batch_count, 3);
      assert.equal((await jobRow(second.jobId)).batch_size, 100);
    },
  );

  await check(
    'planning 100,000 eligible targets stays within 5 seconds at p95 over 20 runs',
    async () => {
      const preview = await makePreview({
        total: 100_000,
        createdBy: requester,
        unchangedRow: false,
      });
      const input = inputOf(preview.previewId, confirmer);
      const runs = 20;
      const times = [];
      for (let run = 0; run < runs; run += 1) {
        const client = await connect('cc-app', 'cc-app');
        const staged = [];
        try {
          await client.query('BEGIN');
          const started = performance.now();
          await planner.plan(client, input, staged);
          times.push(performance.now() - started);
          await client.query('ROLLBACK');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          await close(client);
        }
        for (const file of staged)
          await artifactStore
            .discardStaged({
              artifactId: file.artifactId,
              attemptId: file.attemptId,
            })
            .catch(() => undefined);
      }
      const sorted = [...times].sort((left, right) => left - right);
      const percentile = (value) =>
        sorted[Math.min(sorted.length - 1, Math.ceil(value * runs) - 1)];
      const p50 = percentile(0.5);
      const p95 = percentile(0.95);
      process.stderr.write(
        `planning 100,000 targets: runs=${runs} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms\n`,
      );
      results.push(
        `planning budget: runs=${runs} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms`,
      );
      assert.ok(p95 <= 5000, `p95 ${p95.toFixed(1)}ms exceeds 5000ms`);
      assert.deepEqual(await targetCount(preview.previewId), {
        targets: 100_000,
        fields: 200_000,
      });
    },
  );

  await check(
    'the application role holds the planner functions and another role does not',
    async () => {
      for (const signature of [
        'cc.create_job_plan(text,uuid,uuid,uuid,integer,uuid,text,integer,jsonb)',
        'cc.drop_confirmed_preview_targets(jsonb)',
      ]) {
        const privileges = await adminRow(
          `SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS application,
            has_function_privilege('cc-kestra',$1,'EXECUTE') AS other`,
          [signature],
        );
        assert.equal(privileges.application, true, signature);
        assert.equal(privileges.other, false, signature);
      }
    },
  );

  const principalIds = principals.splice(0);
  for (const id of principalIds)
    await migrator
      .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
      .catch(() => undefined);
  await migrator
    .query('DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])', [
      principalIds,
    ])
    .catch(() => undefined);
  if (connectionActive !== true)
    await migrator
      .query('UPDATE cc.google_connection SET active=$2 WHERE customer_id=$1', [
        customer,
        connectionActive,
      ])
      .catch(() => undefined);
  await artifactStore.close();
  await rm(root, { recursive: true, force: true });
  if (failures.length > 0)
    throw new Error(`The job planner checks failed: ${failures.join(', ')}`);
  return results;
}
