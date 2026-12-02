import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';

// The controller and its Nest services carry decorators, and Node's type-stripping loader refuses
// decorator syntax. Transform only the TypeScript modules that use decorators. Every other module
// keeps the default loader.
const decorator = /(^|\n)\s*@[A-Z][A-Za-z]*\(/;
registerHooks({
  load(url, context, nextLoad) {
    if (
      url.startsWith('file:') &&
      url.endsWith('.ts') &&
      !url.includes('/node_modules/')
    ) {
      const file = fileURLToPath(url);
      const source = readFileSync(file, 'utf8');
      if (decorator.test(source)) {
        const transformed = transformSync(source, {
          loader: 'ts',
          format: 'esm',
          target: 'node24',
          sourcefile: file,
          tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
        });
        return {
          format: 'module',
          source: transformed.code,
          shortCircuit: true,
        };
      }
    }
    return nextLoad(url, context);
  },
});

const load = async () => {
  const updates = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/device-updates.ts'),
    ).href
  );
  const selection = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/device-selection.ts'),
    ).href
  );
  const actions = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/device-updates-actions.ts'),
    ).href
  );
  const authorize = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/auth/authorize-action.ts'),
    ).href
  );
  const artifacts = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/storage/json-artifact.ts'),
    ).href
  );
  const store = await import(
    pathToFileURL(resolve(process.cwd(), 'deployment/storage/index.mjs')).href
  );
  const controller = await import(
    pathToFileURL(
      resolve(
        process.cwd(),
        'api/src/app/devices/device-updates.controller.ts',
      ),
    ).href
  );
  const devices = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/devices.service.ts'),
    ).href
  );
  const auth = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/auth/auth.service.ts'))
      .href
  );
  const database = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/database/database.service.ts'),
    ).href
  );
  const confirm = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/device-write-confirm.ts'),
    ).href
  );
  const plannerModule = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/jobs/job-planner.ts'))
      .href
  );
  return {
    DeviceUpdates: updates.DeviceUpdates,
    DeviceWriteConfirm: confirm.DeviceWriteConfirm,
    JobPlanner: plannerModule.JobPlanner,
    manifestDigest: updates.manifestDigest,
    targetDocument: updates.targetDocument,
    selectionStorageKey: selection.selectionStorageKey,
    requireDeviceUpdateActions: actions.requireDeviceUpdateActions,
    authorizeAction: authorize.authorizeAction,
    storeJsonDocument: artifacts.storeJsonDocument,
    createArtifactStore: store.createArtifactStore,
    DeviceUpdatesController: controller.DeviceUpdatesController,
    DevicesService: devices.DevicesService,
    AuthService: auth.AuthService,
    DatabaseService: database.DatabaseService,
  };
};

/** The preview, confirmation, selection expiry, and manifest checks of card B3. */
export async function qualifyDeviceUpdates({
  runtime,
  migrator,
  connect,
  issuer,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const {
    DeviceUpdates,
    DeviceWriteConfirm,
    JobPlanner,
    manifestDigest,
    targetDocument,
    selectionStorageKey,
    requireDeviceUpdateActions,
    authorizeAction,
    storeJsonDocument,
    createArtifactStore,
    DeviceUpdatesController,
    DevicesService,
    AuthService,
    DatabaseService,
  } = await load();
  const actor = randomUUID();
  const key = { gridId: 'devices', tabId: 'b3' };
  const selectionKey = selectionStorageKey(actor, key);
  const selections = new Map();
  const cache = { get: async (name) => selections.get(name) ?? null };
  const createdArtifacts = new Set();
  // R1-F4: the real artifact store writes cc.artifacts and the filesystem, so the reference
  // protocol is tested against both instead of a Map. Card B9c stages the job files here, inside
  // the confirmation transaction.
  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-b3-artifacts-'));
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
  let artifactFailure = false;
  /** The files that the planner staged in this suite. */
  const stagings = [];
  const plannerStorage = {
    async storeJsonStreamWithin(client, source, maxBytes) {
      if (artifactFailure)
        throw new Error('The artifact store is unavailable.');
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
  const planner = new JobPlanner(plannerStorage);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
  const confirmationsFor = (target, storage = plannerStorage) =>
    new DeviceWriteConfirm(target, new JobPlanner(storage), storage);
  const confirmations = confirmationsFor(database);
  const updates = new DeviceUpdates(database, cache, confirmations);
  /**
   * The old confirmation of card B10, as today's path runs it: read the preview manifest through
   * `cc.read_device_update_preview_manifest`, store it, and confirm through
   * `cc.confirm_device_update_preview`. The planner drops the preview targets, so a check that
   * reads the operations or the manifest of an old job takes its job from here.
   */
  const oldPathStage = async (
    preview,
    version = session.identity.permissionVersion,
  ) => {
    const previewId = preview.previewId ?? preview.preview_id;
    const manifest = (
      await database.connection.query(
        `SELECT cc.read_device_update_preview_manifest($1::uuid,$2::integer,$3::text,$4::uuid)
          AS result`,
        [session.identity.id, version, customer, previewId],
      )
    ).rows[0].result;
    if (manifest.outcome !== 'manifest')
      throw new Error(
        `The manifest read answered ${JSON.stringify(manifest)}.`,
      );
    const artifactId = await storeJsonDocument(
      artifactStore,
      manifest.manifest,
    );
    createdArtifacts.add(artifactId);
    return {
      previewId,
      digest: manifest.manifest.preview.manifestDigest,
      artifactId,
    };
  };
  /** One confirmation through the old function, for a check that reads its operations. */
  const oldPathConfirm = async (
    preview,
    version = session.identity.permissionVersion,
  ) => {
    const staged = await oldPathStage(preview, version);
    const result = (
      await database.connection.query(
        `SELECT cc.confirm_device_update_preview($1::uuid,$2::integer,$3::text,
          $4::uuid,$5::text,$6::text,$7::uuid) AS result`,
        [
          session.identity.id,
          version,
          customer,
          staged.previewId,
          staged.digest,
          staged.artifactId,
          randomUUID(),
        ],
      )
    ).rows[0].result;
    if (result.outcome !== 'created')
      throw new Error(`The old path answered ${JSON.stringify(result)}.`);
    return result.receipt;
  };
  const current = { customerId: customer, generation };
  const grants = () => [
    {
      action: 'devices:read',
      scope: { kind: 'district', customerId: customer },
    },
    {
      action: 'devices:write',
      scope: { kind: 'district', customerId: customer },
    },
    {
      action: 'devices:bulk-actions',
      scope: { kind: 'district', customerId: customer },
    },
  ];
  const session = {
    identity: {
      id: actor,
      displayName: 'B3 preview actor',
      permissions: [],
      permissionVersion: 1,
      grants: grants(),
      preferences: {},
    },
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    csrfToken: 'a'.repeat(64),
  };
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
  const rejects = async (promise, reason, status) => {
    try {
      await promise;
    } catch (error) {
      if (reason && error.getResponse?.().reason !== reason)
        throw new Error(
          `reason ${JSON.stringify(error.getResponse?.())} instead of ${reason}`,
        );
      if (status && error.getStatus?.() !== status)
        throw new Error(`status ${error.getStatus?.()} instead of ${status}`);
      return error;
    }
    assert.fail(`expected ${reason ?? 'a rejection'}`);
  };
  const raw = (extra = {}) =>
    JSON.stringify({
      terms: [],
      groups: [],
      additions: [],
      exceptions: [],
      changedAt: new Date().toISOString(),
      ...extra,
    });
  const fresh = (additions) => selections.set(selectionKey, raw({ additions }));
  const insertDevice = async (id, extra = {}) =>
    migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
         annotated_location,status,last_entity_sync,removed_at)
       VALUES($1,$2,$3,'B3 model',$4,'/B3 School',$5,'ACTIVE',clock_timestamp(),$6)
       ON CONFLICT(customer_id,device_id) DO UPDATE SET annotated_location=EXCLUDED.annotated_location,
         removed_at=EXCLUDED.removed_at,last_entity_sync=clock_timestamp()`,
      [
        customer,
        id,
        `SN-${id}`,
        `AT-${id}`,
        extra.value ?? null,
        extra.removed ?? null,
      ],
    );
  const createPrincipal = async (label, actions) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `b3-${label}-${id}`, `B3 ${label}`],
    );
    for (const action of actions)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          action,
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    return id;
  };
  const removePrincipal = async (id) => {
    await migrator.query(
      'DELETE FROM cc.device_update_jobs WHERE job_id IN (SELECT job_id FROM cc.jobs WHERE requested_by=$1)',
      [id],
    );
    await migrator.query(
      'DELETE FROM cc.device_update_previews WHERE created_by=$1',
      [id],
    );
    await migrator.query('DELETE FROM cc.jobs WHERE requested_by=$1', [id]);
    await migrator.query(
      'DELETE FROM cc.application_grants WHERE principal_id=$1',
      [id],
    );
    await migrator.query('DELETE FROM cc.application_principals WHERE id=$1', [
      id,
    ]);
  };
  const sessionFor = (id, version, grants = session.identity.grants) => ({
    ...session,
    identity: { ...session.identity, id, permissionVersion: version, grants },
  });
  const recordingStorage = () => {
    const before = stagings.length;
    return {
      get stored() {
        return { length: stagings.length - before };
      },
      storage: plannerStorage,
    };
  };
  const cleanup = async () => {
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
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'b3-%'",
      [customer],
    );
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'ib4-%'",
      [customer],
    );
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'ib5-%'",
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
      [actor, issuer, `b3-${actor}`, 'B3 preview actor'],
    );
    for (const grant of grants())
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [actor, grant.action, JSON.stringify(grant.scope)],
      );
    await insertDevice('b3-a');
    await insertDevice('b3-b', { value: 'Room 1' });
    await insertDevice('b3-c', { value: 'Room 12' });
    await insertDevice('b3-removed', { removed: new Date() });
    fresh(['b3-a', 'b3-b', 'b3-c', 'b3-removed']);

    let preview;
    await check(
      'B3 preview freezes eligible, unchanged, and excluded targets',
      async () => {
        preview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        assert.equal(preview.selected, 4);
        assert.equal(preview.eligible, 2);
        assert.equal(preview.unchanged, 1);
        assert.equal(preview.excluded, 1);
        const rows = (
          await migrator.query(
            `SELECT disposition FROM cc.device_update_preview_targets WHERE preview_id=$1`,
            [preview.previewId],
          )
        ).rows;
        assert.equal(rows.length, 4);
      },
    );

    let job;
    await check(
      'B3 a matching device added between the preview and the confirmation never joins',
      async () => {
        selections.set(
          selectionKey,
          raw({
            terms: [
              [
                {
                  field: 'serialNumber',
                  operator: 'startsWith',
                  value: 'SN-b3-',
                },
              ],
            ],
          }),
        );
        const frozen = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        assert.equal(frozen.selected, 3);
        assert.equal(frozen.eligible, 2);
        assert.equal(frozen.unchanged, 1);
        // The device matches the selection and arrives before the first confirmation.
        await insertDevice('b3-d');
        const confirmed = await oldPathConfirm(frozen);
        const operations = (
          await migrator.query(
            'SELECT device_id FROM cc.device_update_operations WHERE job_id=$1 ORDER BY operation_number',
            [confirmed.jobId],
          )
        ).rows.map((row) => row.device_id);
        assert.deepEqual(
          operations,
          ['b3-a', 'b3-b'],
          'Only the frozen eligible targets become operations.',
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT count(*)::integer AS count FROM cc.device_update_preview_targets
               WHERE preview_id=$1 AND device_id='b3-d'`,
              [frozen.previewId],
            )
          ).rows[0].count,
          0,
          'The added device never joins the frozen targets.',
        );
      },
    );

    await check(
      'B3 confirmation creates one accepted job and its operations',
      async () => {
        const confirmed = await oldPathConfirm(preview);
        job = confirmed;
        assert.equal(job.status, 'accepted');
        assert.equal(job.deviceCount, 2);
        assert.equal(job.updateCount, 2);
        const ops = (
          await migrator.query(
            'SELECT device_id,status,batch FROM cc.device_update_operations WHERE job_id=$1 ORDER BY operation_number',
            [job.jobId],
          )
        ).rows;
        assert.deepEqual(
          ops.map((row) => row.device_id),
          ['b3-a', 'b3-b'],
        );
        assert.ok(
          ops.every((row) => row.status === 'pending' && row.batch === 0),
        );
      },
    );

    await check(
      'B3c the API confirmation creates one running pipeline job with batches',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const confirmed = await updates.confirm(
          session,
          current,
          other.previewId,
          { manifestDigest: other.manifestDigest, acknowledged: true },
        );
        assert.equal(confirmed.existing, false);
        assert.equal(confirmed.receipt.deviceCount, 1);
        assert.equal(confirmed.receipt.updateCount, 1);
        const pipeline = (
          await migrator.query(
            `SELECT j.status,j.kind,j.target_count,j.batch_count,j.batch_size,
              (SELECT count(*)::integer FROM cc.job_batches b WHERE b.job_id=j.job_id) AS batches,
              (SELECT count(*)::integer FROM cc.device_update_operations o
                WHERE o.job_id=j.job_id) AS operations
            FROM cc.jobs j WHERE j.job_id=$1`,
            [confirmed.receipt.jobId],
          )
        ).rows[0];
        assert.deepEqual(pipeline, {
          status: 'running',
          kind: 'device-update',
          target_count: 1,
          batch_count: 1,
          batch_size: 500,
          batches: 1,
          operations: 0,
        });
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_preview_targets WHERE preview_id=$1',
              [other.previewId],
            )
          ).rows[0].count,
          0,
          'The planner drops the confirmed targets.',
        );
      },
    );

    await check(
      'B3 a device added after the preview never joins the job',
      async () => {
        await insertDevice('b3-d');
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_operations WHERE job_id=$1',
              [job.jobId],
            )
          ).rows[0].count,
          2,
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT count(*)::integer AS count FROM cc.device_update_preview_targets
             WHERE preview_id=$1 AND device_id='b3-d'`,
              [preview.previewId],
            )
          ).rows[0].count,
          0,
        );
      },
    );

    await check('B3 a second confirmation returns the same job', async () => {
      const again = await updates.confirm(session, current, preview.previewId, {
        manifestDigest: preview.manifestDigest,
        acknowledged: true,
      });
      assert.equal(again.existing, true);
      assert.equal(again.receipt.jobId, job.jobId);
      assert.equal(again.receipt.deviceCount, 2);
      assert.equal(again.receipt.updateCount, 2);
      assert.equal(
        (
          await migrator.query(
            `SELECT count(*)::integer AS count FROM cc.jobs j
             JOIN cc.device_update_previews p ON p.job_id=j.job_id
             WHERE p.preview_id=$1`,
            [preview.previewId],
          )
        ).rows[0].count,
        1,
      );
    });

    const confirmDuplicate = async (preview, version = 1) =>
      (
        await database.connection.query(
          `SELECT cc.confirm_device_update_preview($1::uuid,$2::integer,$3::text,
            $4::uuid,$5::text,$6::text,$7::uuid) AS result`,
          [
            actor,
            version,
            customer,
            preview.previewId,
            preview.manifestDigest,
            randomUUID(),
            randomUUID(),
          ],
        )
      ).rows[0].result;

    await check(
      'B3 a revoked grant blocks a duplicate confirmation',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const first = await updates.confirm(session, current, other.previewId, {
          manifestDigest: other.manifestDigest,
          acknowledged: true,
        });
        assert.equal(first.existing, false);
        await migrator.query(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
          [actor],
        );
        try {
          const result = await confirmDuplicate(other);
          assert.equal(
            result.outcome,
            'permission-changed',
            'The final function checks the grant before the existing receipt.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
               JOIN cc.device_update_previews p ON p.job_id=j.job_id
               WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            1,
            'The refused duplicate creates no second job.',
          );
        } finally {
          await migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
            [
              actor,
              'devices:bulk-actions',
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
        }
      },
    );

    await check(
      'B3 a disabled principal gets no duplicate confirmation receipt',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const first = await updates.confirm(session, current, other.previewId, {
          manifestDigest: other.manifestDigest,
          acknowledged: true,
        });
        assert.equal(first.existing, false);
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [actor],
        );
        try {
          const result = await confirmDuplicate(other);
          assert.equal(result.outcome, 'permission-changed');
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            1,
          );
        } finally {
          await migrator.query(
            'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
            [actor],
          );
        }
      },
    );

    await check(
      'B3 an obsolete session version gets no duplicate confirmation receipt',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const first = await updates.confirm(session, current, other.previewId, {
          manifestDigest: other.manifestDigest,
          acknowledged: true,
        });
        assert.equal(first.existing, false);
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
          [actor],
        );
        try {
          const result = await confirmDuplicate(other, 1);
          assert.equal(result.outcome, 'permission-changed');
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            1,
          );
        } finally {
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=1 WHERE id=$1',
            [actor],
          );
        }
      },
    );

    await check('B3 the manifest artifact exists for each job', async () => {
      const row = (
        await migrator.query(
          'SELECT manifest_artifact_id FROM cc.device_update_jobs WHERE job_id=$1',
          [job.jobId],
        )
      ).rows[0];
      assert.ok(row.manifest_artifact_id);
      const chunks = [];
      for await (const chunk of await artifactStore.openRead(
        row.manifest_artifact_id,
      ))
        chunks.push(chunk);
      const document = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(document.preview.previewId, preview.previewId);
      assert.equal(document.targets.length, 4);
      assert.equal(document.requester, actor);
      assert.equal(document.confirmer, actor);
    });

    await check(
      'B3 confirmation references the published manifest artifact',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const confirmed = await updates.confirm(
          session,
          current,
          other.previewId,
          { manifestDigest: other.manifestDigest, acknowledged: true },
        );
        const artifactId = (
          await migrator.query(
            'SELECT manifest_artifact_id FROM cc.device_update_jobs WHERE job_id=$1',
            [confirmed.receipt.jobId],
          )
        ).rows[0].manifest_artifact_id;
        const artifact = (
          await migrator.query('SELECT * FROM cc.artifacts WHERE id=$1', [
            artifactId,
          ])
        ).rows[0];
        assert.equal(artifact.publication_state, 'ready');
        assert.equal(artifact.active, false);
        assert.equal(
          artifact.reference_count,
          1,
          'The job references its manifest artifact.',
        );
        assert.equal(artifact.job_id, confirmed.receipt.jobId);
        assert.equal(
          await artifactStore.remove({
            artifactId,
            attemptId: artifact.attempt_id,
          }),
          false,
          'A referenced manifest artifact is not removable.',
        );
        const chunks = [];
        for await (const chunk of await artifactStore.openRead(artifactId))
          chunks.push(chunk);
        const document = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(document.action, 'annotated-location');
        assert.equal(document.confirmer, actor);
        assert.equal(document.jobId, confirmed.receipt.jobId);
      },
    );

    await check(
      'B3 a rolled-back confirmation leaves the manifest unreferenced',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const artifactId = await storeJsonDocument(artifactStore, {
          preview: {
            previewId: other.previewId,
            manifestDigest: other.manifestDigest,
          },
          targets: [],
          requester: actor,
          confirmer: actor,
        });
        createdArtifacts.add(artifactId);
        const attemptId = (
          await migrator.query(
            'SELECT attempt_id FROM cc.artifacts WHERE id=$1',
            [artifactId],
          )
        ).rows[0].attempt_id;
        const client = await connect('cc-app', 'cc-app');
        try {
          await client.query('BEGIN');
          const result = (
            await client.query(
              `SELECT cc.confirm_device_update_preview($1::uuid,$2::integer,$3::text,
                $4::uuid,$5::text,$6::text,$7::uuid) AS result`,
              [
                actor,
                1,
                customer,
                other.previewId,
                other.manifestDigest,
                artifactId,
                randomUUID(),
              ],
            )
          ).rows[0].result;
          assert.equal(result.outcome, 'created');
          assert.equal(
            (
              await client.query(
                'SELECT reference_count FROM cc.artifacts WHERE id=$1',
                [artifactId],
              )
            ).rows[0].reference_count,
            1,
            'The confirmation references the artifact inside its transaction.',
          );
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
        assert.equal(
          (
            await migrator.query(
              'SELECT reference_count FROM cc.artifacts WHERE id=$1',
              [artifactId],
            )
          ).rows[0].reference_count,
          0,
          'The rollback releases the reference.',
        );
        assert.equal(
          await artifactStore.remove({ artifactId, attemptId }),
          true,
          'An unreferenced manifest is removable.',
        );
      },
    );

    await check(
      'B3 a manifest removed before the confirmation fails it',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const staged = await oldPathStage(other);
        const attemptId = (
          await migrator.query(
            'SELECT attempt_id FROM cc.artifacts WHERE id=$1',
            [staged.artifactId],
          )
        ).rows[0].attempt_id;
        assert.equal(
          await artifactStore.remove({
            artifactId: staged.artifactId,
            attemptId,
          }),
          true,
        );
        // The old function checks the manifest artifact of its caller. A removed manifest refuses
        // the confirmation, as today's API path answers a 500 from this outcome.
        const result = (
          await database.connection.query(
            `SELECT cc.confirm_device_update_preview($1::uuid,$2::integer,$3::text,
              $4::uuid,$5::text,$6::text,$7::uuid) AS result`,
            [
              session.identity.id,
              1,
              customer,
              staged.previewId,
              staged.digest,
              staged.artifactId,
              randomUUID(),
            ],
          )
        ).rows[0].result;
        assert.equal(result.outcome, 'artifact-missing');
        assert.equal(
          (
            await migrator.query(
              'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
              [staged.previewId],
            )
          ).rows[0].job_id,
          null,
          'The refused preview holds no job.',
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT count(*)::integer AS count FROM cc.jobs j
               JOIN cc.device_update_previews p ON p.job_id=j.job_id
               WHERE p.preview_id=$1`,
              [staged.previewId],
            )
          ).rows[0].count,
          0,
          'A missing manifest creates no job.',
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.artifacts WHERE id=$1',
              [staged.artifactId],
            )
          ).rows[0].count,
          0,
          'The removed manifest holds no artifact row.',
        );
      },
    );

    await check('B3 a digest mismatch gives 409 preview-changed', async () => {
      fresh(['b3-a']);
      const other = await updates.preview(session, current, {
        ...key,
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
        ],
      });
      await rejects(
        updates.confirm(session, current, other.previewId, {
          manifestDigest: '0'.repeat(64),
          acknowledged: true,
        }),
        'preview-changed',
        409,
      );
    });

    await check('B3 an expired preview gives 410 preview-expired', async () => {
      fresh(['b3-a']);
      const other = await updates.preview(session, current, {
        ...key,
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
        ],
      });
      await migrator.query(
        "UPDATE cc.device_update_previews SET expires_at=clock_timestamp()-interval '1 minute' WHERE preview_id=$1",
        [other.previewId],
      );
      await rejects(
        updates.previewById(session, other.previewId),
        'preview-expired',
        410,
      );
      await rejects(
        updates.confirm(session, current, other.previewId, {
          manifestDigest: other.manifestDigest,
          acknowledged: true,
        }),
        'preview-expired',
        410,
      );
    });

    await check(
      'B3 zero eligible targets give 422 nothing-to-update',
      async () => {
        fresh(['b3-c']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        assert.equal(other.eligible, 0);
        await rejects(
          updates.confirm(session, current, other.previewId, {
            manifestDigest: other.manifestDigest,
            acknowledged: true,
          }),
          'nothing-to-update',
          422,
        );
      },
    );

    await check(
      'B3 a selection that resolves to no devices gives 422 nothing-selected',
      async () => {
        selections.set(selectionKey, raw({ additions: ['b3-missing'] }));
        await rejects(
          updates.preview(session, current, {
            ...key,
            changes: [{ field: 'annotatedLocation', mode: 'clear' }],
          }),
          'nothing-selected',
          422,
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT count(*)::integer AS count FROM cc.device_update_previews
               WHERE created_by=$1 AND selected=0`,
              [actor],
            )
          ).rows[0].count,
          0,
          'An empty resolution creates no preview.',
        );
        selections.set(
          selectionKey,
          raw({
            terms: [
              [
                {
                  field: 'serialNumber',
                  operator: 'startsWith',
                  value: 'ZZZ-no-device',
                },
              ],
            ],
          }),
        );
        await rejects(
          updates.preview(session, current, {
            ...key,
            changes: [{ field: 'annotatedLocation', mode: 'clear' }],
          }),
          'nothing-selected',
          422,
        );
      },
    );

    await check('B3 a grant change gives 409 permission-changed', async () => {
      fresh(['b3-a']);
      const other = await updates.preview(session, current, {
        ...key,
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
        ],
      });
      await migrator.query(
        "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
        [actor],
      );
      await rejects(
        updates.confirm(session, current, other.previewId, {
          manifestDigest: other.manifestDigest,
          acknowledged: true,
        }),
        'permission-changed',
        409,
      );
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          actor,
          'devices:bulk-actions',
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    });

    await check(
      'B3 a connection change gives 409 connection-changed',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        await migrator.query('UPDATE cc.google_connection SET active=false');
        try {
          await rejects(
            updates.confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            'connection-changed',
            409,
          );
        } finally {
          await migrator.query('UPDATE cc.google_connection SET active=true');
        }
      },
    );

    await check(
      'B3 a permission version change after the preview gives 409 permission-changed',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const recorder = recordingStorage();
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
          [actor],
        );
        try {
          await rejects(
            new DeviceUpdates(
              database,
              cache,
              confirmationsFor(database, recorder.storage),
            ).confirm(sessionFor(actor, 2), current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            'permission-changed',
            409,
          );
          assert.equal(
            recorder.stored.length,
            0,
            'A stale preview stores no manifest artifact.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            0,
            'A stale preview creates no job.',
          );
        } finally {
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=1 WHERE id=$1',
            [actor],
          );
        }
      },
    );

    await check(
      'B3 an action version change after the preview gives 409 preview-changed',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const recorder = recordingStorage();
        await migrator.query(
          'UPDATE cc.device_update_previews SET action_version=1 WHERE preview_id=$1',
          [other.previewId],
        );
        try {
          await rejects(
            new DeviceUpdates(
              database,
              cache,
              confirmationsFor(database, recorder.storage),
            ).confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            'preview-changed',
            409,
          );
          assert.equal(
            recorder.stored.length,
            0,
            'A changed action version stores no manifest artifact.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            0,
            'A changed action version creates no job.',
          );
        } finally {
          await migrator.query(
            'UPDATE cc.device_update_previews SET action_version=1 WHERE preview_id=$1',
            [other.previewId],
          );
        }
      },
    );

    await check(
      'B3 an expired selection gives expiredAt and 409 selection-expired',
      async () => {
        const changedAt = new Date(
          Date.now() - 13 * 60 * 60 * 1000,
        ).toISOString();
        selections.set(selectionKey, raw({ additions: ['b3-a'], changedAt }));
        const error = await rejects(
          updates.preview(session, current, {
            ...key,
            changes: [{ field: 'annotatedLocation', mode: 'clear' }],
          }),
          'selection-expired',
          409,
        );
        assert.equal(
          error.getResponse().expiredAt,
          new Date(Date.parse(changedAt) + 12 * 60 * 60 * 1000).toISOString(),
        );
      },
    );

    await check(
      'B3 an approved job keeps its operations after the selection expires',
      async () => {
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_operations WHERE job_id=$1',
              [job.jobId],
            )
          ).rows[0].count,
          2,
        );
        const again = await updates.confirm(
          session,
          current,
          preview.previewId,
          {
            manifestDigest: preview.manifestDigest,
            acknowledged: true,
          },
        );
        assert.equal(again.existing, true);
        assert.equal(again.receipt.jobId, job.jobId);
      },
    );

    await check(
      'B3 an unexpired preview stays confirmable after the selection expires',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const changedAt = new Date(
          Date.now() - 13 * 60 * 60 * 1000,
        ).toISOString();
        selections.set(selectionKey, raw({ additions: ['b3-a'], changedAt }));
        const confirmed = await updates.confirm(
          session,
          current,
          other.previewId,
          {
            manifestDigest: other.manifestDigest,
            acknowledged: true,
          },
        );
        assert.equal(confirmed.existing, false);
        assert.equal(confirmed.receipt.deviceCount, 1);
      },
    );

    await check('B3 an artifact failure fails the confirmation', async () => {
      fresh(['b3-a']);
      const other = await updates.preview(session, current, {
        ...key,
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
        ],
      });
      const before = (
        await migrator.query(
          'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
          [actor],
        )
      ).rows[0].count;
      artifactFailure = true;
      try {
        await rejects(
          updates.confirm(session, current, other.previewId, {
            manifestDigest: other.manifestDigest,
            acknowledged: true,
          }),
          undefined,
          undefined,
        );
      } finally {
        artifactFailure = false;
      }
      assert.equal(
        (
          await migrator.query(
            'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
            [actor],
          )
        ).rows[0].count,
        before,
      );
    });

    await check(
      'B3 the runtime role cannot insert or update a preview, job, or operation table',
      async () => {
        const tables = [
          'cc.device_update_previews',
          'cc.device_update_preview_targets',
          'cc.jobs',
          'cc.device_update_jobs',
          'cc.device_update_operations',
        ];
        for (const table of tables)
          for (const privilege of ['INSERT', 'UPDATE'])
            assert.equal(
              (
                await migrator.query(
                  `SELECT has_table_privilege('cc-app',$1,$2) AS held`,
                  [table, privilege],
                )
              ).rows[0].held,
              false,
              `The runtime role holds no ${privilege} on ${table}.`,
            );
      },
    );

    await check(
      'B3 the runtime role cannot read the delegated subject',
      async () => {
        assert.equal(
          (
            await migrator.query(
              `SELECT has_column_privilege('cc-app','cc.google_credentials',
                'delegated_subject','SELECT') AS held`,
            )
          ).rows[0].held,
          false,
          'The runtime role reads no delegated subject.',
        );
        const reader = await connect('cc-app', 'cc-app');
        try {
          await reader.query('BEGIN');
          const code = await reader
            .query(
              'SELECT delegated_subject FROM cc.google_credentials LIMIT 0',
            )
            .then(
              () => 'allowed',
              (error) => error.code,
            );
          await reader.query('ROLLBACK');
          assert.equal(code, '42501');
        } finally {
          await reader.end();
        }
      },
    );

    await check(
      'B3 the runtime role cannot read the connection generation',
      async () => {
        assert.equal(
          (
            await migrator.query(
              `SELECT has_column_privilege('cc-app','cc.google_connection',
                'generation','SELECT') AS held`,
            )
          ).rows[0].held,
          false,
          'The runtime role reads no connection generation.',
        );
        const reader = await connect('cc-app', 'cc-app');
        try {
          await reader.query('BEGIN');
          const code = await reader
            .query('SELECT generation FROM cc.google_connection LIMIT 0')
            .then(
              () => 'allowed',
              (error) => error.code,
            );
          await reader.query('ROLLBACK');
          assert.equal(code, '42501');
        } finally {
          await reader.end();
        }
      },
    );

    await check('B3 the runtime role write statements are denied', async () => {
      const writer = await connect('cc-app', 'cc-app');
      const statements = [
        'INSERT INTO cc.device_update_previews SELECT * FROM cc.device_update_previews LIMIT 0',
        'UPDATE cc.device_update_previews SET job_id=job_id WHERE false',
        'INSERT INTO cc.device_update_preview_targets SELECT * FROM cc.device_update_preview_targets LIMIT 0',
        'UPDATE cc.device_update_preview_targets SET serial_number=serial_number WHERE false',
        'INSERT INTO cc.jobs SELECT * FROM cc.jobs LIMIT 0',
        'UPDATE cc.jobs SET revision=revision WHERE false',
        'INSERT INTO cc.device_update_jobs SELECT * FROM cc.device_update_jobs LIMIT 0',
        'UPDATE cc.device_update_jobs SET action=action WHERE false',
        'INSERT INTO cc.device_update_operations SELECT * FROM cc.device_update_operations LIMIT 0',
        'UPDATE cc.device_update_operations SET status=status WHERE false',
      ];
      try {
        for (const text of statements) {
          await writer.query('BEGIN');
          const code = await writer.query(text).then(
            () => 'allowed',
            (error) => error.code,
          );
          await writer.query('ROLLBACK');
          assert.equal(code, '42501', `${text} is denied.`);
        }
      } finally {
        await writer.end();
      }
    });

    await check(
      'B3 the device update action helper answers 403 and writes access-denied',
      async () => {
        const limited = await createPrincipal('limited-request', [
          'devices:read',
          'devices:write',
        ]);
        const limitedGrants = ['devices:read', 'devices:write'].map(
          (action) => ({
            action,
            scope: { kind: 'district', customerId: customer },
          }),
        );
        const correlationId = randomUUID();
        const auth = {
          async authorize(authorizedSession, action, resource, correlation) {
            await authorizeAction(
              {
                phase: 3,
                audit: async (event, id, actorId, detail) => {
                  await migrator.query(
                    'INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail) VALUES($1,$2,$3,$4,$5)',
                    [randomUUID(), actorId, event, id, detail],
                  );
                },
              },
              authorizedSession,
              action,
              resource,
              correlation,
            );
          },
        };
        try {
          let error;
          try {
            await requireDeviceUpdateActions(
              auth,
              sessionFor(limited, 1, limitedGrants),
              customer,
              correlationId,
            );
          } catch (failure) {
            error = failure;
          }
          assert.equal(
            typeof error?.getStatus,
            'function',
            'The request answers with an HTTP error.',
          );
          assert.equal(error.getStatus(), 403);
          const rows = (
            await migrator.query(
              `SELECT actor_id,detail FROM cc.security_events
               WHERE event='access-denied' AND correlation_id=$1`,
              [correlationId],
            )
          ).rows;
          assert.deepEqual(rows, [
            { actor_id: limited, detail: 'devices:bulk-actions' },
          ]);
        } finally {
          await migrator.query(
            'DELETE FROM cc.security_events WHERE correlation_id=$1',
            [correlationId],
          );
          await removePrincipal(limited);
        }
      },
    );

    await check(
      'B3 a preview request through the controller without devices:bulk-actions answers 403 and writes access-denied',
      async () => {
        const limited = await createPrincipal('controller-request', [
          'devices:read',
          'devices:write',
        ]);
        const limitedGrants = ['devices:read', 'devices:write'].map(
          (action) => ({
            action,
            scope: { kind: 'district', customerId: customer },
          }),
        );
        const controllerKey = {
          gridId: 'devices',
          tabId: '66666666-6666-4666-8666-666666666666',
        };
        const limitedSelectionKey = selectionStorageKey(limited, controllerKey);
        selections.set(limitedSelectionKey, raw({ additions: ['b3-a'] }));
        const correlationId = randomUUID();
        // R2-F2 (round 4): the real controller runs the real AuthService.authorize, and the real
        // DatabaseService.audit writes the row through the runtime role.
        const appDatabase = new DatabaseService({ deployment: undefined });
        appDatabase.pool = {
          query: (text, values) => runtime.query(text, values),
        };
        const authService = new AuthService(
          { deployment: { phase: 3 } },
          appDatabase,
          {},
          {},
          {},
        );
        const devicesService = new DevicesService(database, {}, {});
        const controller = new DeviceUpdatesController(
          devicesService,
          updates,
          authService,
        );
        const request = {
          session: sessionFor(limited, 1, limitedGrants),
          correlationId,
        };
        try {
          await assert.rejects(
            controller.preview(request, {
              ...controllerKey,
              changes: [{ field: 'annotatedLocation', mode: 'clear' }],
            }),
            (error) => {
              assert.equal(
                typeof error?.getStatus,
                'function',
                `The controller answered with ${error}`,
              );
              assert.equal(error.getStatus(), 403);
              return true;
            },
            'The controller answers 403.',
          );
          const rows = (
            await migrator.query(
              `SELECT actor_id,event,correlation_id,detail FROM cc.security_events
               WHERE correlation_id=$1`,
              [correlationId],
            )
          ).rows;
          assert.deepEqual(
            rows,
            [
              {
                actor_id: limited,
                event: 'access-denied',
                correlation_id: correlationId,
                detail: 'devices:bulk-actions',
              },
            ],
            'The real audit path writes the actor, correlation, and action.',
          );
          assert.equal(
            (
              await migrator.query(
                'SELECT count(*)::integer AS count FROM cc.device_update_previews WHERE created_by=$1',
                [limited],
              )
            ).rows[0].count,
            0,
            'The refused request creates no preview.',
          );
        } finally {
          await migrator.query(
            'DELETE FROM cc.security_events WHERE correlation_id=$1',
            [correlationId],
          );
          selections.delete(limitedSelectionKey);
          await removePrincipal(limited);
        }
      },
    );

    await check(
      'B3 a lost grant stores no manifest artifact before the refusal',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        await migrator.query(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
          [actor],
        );
        const recorder = recordingStorage();
        const revoked = new DeviceUpdates(
          database,
          cache,
          confirmationsFor(database, recorder.storage),
        );
        try {
          await rejects(
            revoked.confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            'permission-changed',
            409,
          );
          assert.equal(
            recorder.stored.length,
            0,
            'The begin check refuses before the planner stages a file.',
          );
        } finally {
          await migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
            [
              actor,
              'devices:bulk-actions',
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
        }
      },
    );

    await check(
      'B3 a grant lost after the manifest creates no job',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        // The finish check reads the grant again after the plan staged its files.
        const revokedStorage = {
          async storeJsonStreamWithin(client, source, maxBytes) {
            await migrator.query(
              "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
              [actor],
            );
            return plannerStorage.storeJsonStreamWithin(
              client,
              source,
              maxBytes,
            );
          },
          discardStaged: (descriptor) =>
            plannerStorage.discardStaged(descriptor),
        };
        const revoked = new DeviceUpdates(
          database,
          cache,
          confirmationsFor(database, revokedStorage),
        );
        try {
          await rejects(
            revoked.confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            'permission-changed',
            409,
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            0,
          );
        } finally {
          await migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
            [
              actor,
              'devices:bulk-actions',
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
        }
      },
    );

    await check(
      'B3 two concurrent confirmations create exactly one job',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const left = await connect('cc-app', 'cc-app');
        const right = await connect('cc-app', 'cc-app');
        try {
          const one = new DeviceUpdates(
            databaseFor(left),
            cache,
            confirmationsFor(databaseFor(left)),
          );
          const two = new DeviceUpdates(
            databaseFor(right),
            cache,
            confirmationsFor(databaseFor(right)),
          );
          const [first, second] = await Promise.all([
            one.confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
            two.confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            }),
          ]);
          assert.equal(first.receipt.jobId, second.receipt.jobId);
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [other.previewId],
              )
            ).rows[0].count,
            1,
          );
        } finally {
          await left.end();
          await right.end();
        }
      },
    );

    // R2-F1 (round 4) stays with the old path until card B10 removes it: the clock has no lock. A
    // confirmation that waits on the manifest artifact reads the expiry again after every blocking
    // lock and before its first write.
    const oldPathWaitPastExpiry = async ({ name, lock, blockingLock }) => {
      await check(name, async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const staged = await oldPathStage(other);
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query(lock, [staged.artifactId]);
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const callerPid = (
            await caller.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await migrator.query(
            "UPDATE cc.device_update_previews SET expires_at=clock_timestamp()+interval '3 seconds' WHERE preview_id=$1",
            [staged.previewId],
          );
          pending = caller
            .query(
              `SELECT cc.confirm_device_update_preview($1::uuid,$2::integer,$3::text,
                $4::uuid,$5::text,$6::text,$7::uuid) AS result`,
              [
                session.identity.id,
                1,
                customer,
                staged.previewId,
                staged.digest,
                staged.artifactId,
                randomUUID(),
              ],
            )
            .then(
              (value) => ({ value }),
              (error) => ({ error }),
            );
          let waited = false;
          for (let round = 0; round < 200; round += 1) {
            const held = (
              await migrator.query(
                'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held',
                [callerPid, holderPid],
              )
            ).rows[0].held;
            if (held === true) {
              waited = true;
              break;
            }
            await sleep(25);
          }
          assert.equal(waited, true, blockingLock);
          await sleep(3300);
          await holder.query('COMMIT');
          const answer = await pending;
          assert.equal(
            answer.error,
            undefined,
            `The confirmation failed: ${answer.error?.message}`,
          );
          const result = answer.value.rows[0].result;
          assert.equal(
            result.outcome,
            'preview-expired',
            'The confirmation refuses after the wait crosses the expiry.',
          );
          assert.equal(
            (
              await migrator.query(
                'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
                [staged.previewId],
              )
            ).rows[0].job_id,
            null,
            'The expired preview holds no job.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.jobs j
                 JOIN cc.device_update_previews p ON p.job_id=j.job_id
                 WHERE p.preview_id=$1`,
                [staged.previewId],
              )
            ).rows[0].count,
            0,
            'The expired confirmation creates no job.',
          );
          assert.equal(
            (
              await migrator.query(
                'SELECT reference_count FROM cc.artifacts WHERE id=$1',
                [staged.artifactId],
              )
            ).rows[0].reference_count,
            0,
            'The expired confirmation references no manifest artifact.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending;
          await Promise.allSettled([holder.end(), caller.end()]);
        }
      });
    };

    await oldPathWaitPastExpiry({
      name: 'B3 confirmation rechecks expiry after the manifest advisory lock waits',
      lock: 'SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))',
      blockingLock:
        'The confirmation waits on the manifest artifact advisory lock.',
    });

    await oldPathWaitPastExpiry({
      name: 'B3 confirmation rechecks expiry after the artifact row lock waits',
      lock: 'SELECT 1 FROM cc.artifacts WHERE id=$1 FOR UPDATE',
      blockingLock: 'The confirmation waits on the artifact row lock.',
    });

    await check(
      'B3 confirmation takes the global access lock before its preview row',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        const observer = await connect('cc-migrator', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const callerPid = (
            await caller.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          pending = new DeviceUpdates(
            databaseFor(caller),
            cache,
            confirmationsFor(databaseFor(caller)),
          )
            .confirm(session, current, other.previewId, {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            })
            .then(
              (value) => ({ value }),
              (error) => ({ error }),
            );
          let waited = false;
          for (let round = 0; round < 200; round += 1) {
            const held = (
              await migrator.query(
                'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
                [callerPid, [holderPid]],
              )
            ).rows[0].held;
            if (held === true) {
              waited = true;
              break;
            }
            await sleep(25);
          }
          assert.equal(
            waited,
            true,
            'The confirmation waits for the global access lock.',
          );
          const free = await observer
            .query(
              'SELECT 1 FROM cc.device_update_previews WHERE preview_id=$1 FOR UPDATE NOWAIT',
              [other.previewId],
            )
            .then(
              () => true,
              (error) => error.code,
            );
          assert.equal(
            free,
            true,
            'The confirmation holds no preview row while it waits.',
          );
          await holder.query('COMMIT');
          const answer = await pending;
          assert.equal(answer.error, undefined);
          assert.equal(answer.value.existing, false);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending;
          await Promise.allSettled([
            holder.end(),
            caller.end(),
            observer.end(),
          ]);
        }
      },
    );

    await check(
      'B3 preview creation takes the global access lock before any row lock',
      async () => {
        fresh(['b3-a']);
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        const observer = await connect('cc-migrator', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const callerPid = (
            await caller.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          pending = new DeviceUpdates(
            databaseFor(caller),
            cache,
            confirmationsFor(databaseFor(caller)),
          )
            .preview(session, current, {
              ...key,
              changes: [{ field: 'annotatedLocation', mode: 'clear' }],
            })
            .then(
              (value) => ({ value }),
              (error) => ({ error }),
            );
          let waited = false;
          for (let round = 0; round < 200; round += 1) {
            const held = (
              await migrator.query(
                'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
                [callerPid, [holderPid]],
              )
            ).rows[0].held;
            if (held === true) {
              waited = true;
              break;
            }
            await sleep(25);
          }
          assert.equal(
            waited,
            true,
            'The preview creation waits for the global access lock.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM pg_locks
                 WHERE pid=$1 AND locktype='advisory' AND NOT granted`,
                [callerPid],
              )
            ).rows[0].count,
            1,
            'The preview creation waits on the global advisory lock.',
          );
          const principalFree = await observer
            .query(
              'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE NOWAIT',
              [actor],
            )
            .then(
              () => true,
              (error) => error.code,
            );
          assert.equal(
            principalFree,
            true,
            'The preview creation holds no principal row while it waits.',
          );
          await holder.query('COMMIT');
          const answer = await pending;
          assert.equal(answer.error, undefined);
          assert.equal(answer.value.displayId.length, 6);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending;
          await Promise.allSettled([
            holder.end(),
            caller.end(),
            observer.end(),
          ]);
        }
      },
    );

    await check(
      'B3 preview creation refuses authority revoked while it waits',
      async () => {
        const victim = await createPrincipal('revoked-during-preview', [
          'devices:read',
          'devices:write',
          'devices:bulk-actions',
        ]);
        const victimKey = selectionStorageKey(victim, key);
        selections.set(victimKey, raw({ additions: ['b3-a'] }));
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        const observer = await connect('cc-migrator', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          await holder.query(
            'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
            [victim],
          );
          await holder.query(
            'UPDATE cc.application_principals SET enabled=false, permission_version=2 WHERE id=$1',
            [victim],
          );
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const callerPid = (
            await caller.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          pending = new DeviceUpdates(
            databaseFor(caller),
            cache,
            confirmationsFor(databaseFor(caller)),
          )
            .preview(sessionFor(victim, 1), current, {
              ...key,
              changes: [{ field: 'annotatedLocation', mode: 'clear' }],
            })
            .then(
              (value) => ({ value }),
              (error) => ({ error }),
            );
          let waited = false;
          for (let round = 0; round < 200; round += 1) {
            const held = (
              await migrator.query(
                'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
                [callerPid, [holderPid]],
              )
            ).rows[0].held;
            if (held === true) {
              waited = true;
              break;
            }
            await sleep(25);
          }
          assert.equal(
            waited,
            true,
            'The preview creation waits for the access change.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM pg_locks
                 WHERE pid=$1 AND locktype='advisory' AND NOT granted`,
                [callerPid],
              )
            ).rows[0].count,
            1,
            'The preview creation waits on the global advisory lock.',
          );
          await holder.query('COMMIT');
          const answer = await pending;
          assert.equal(
            typeof answer.error?.getStatus,
            'function',
            'The preview creation answers with an HTTP error.',
          );
          assert.equal(answer.error.getStatus(), 403);
          assert.equal(
            (
              await migrator.query(
                'SELECT count(*)::integer AS count FROM cc.device_update_previews WHERE created_by=$1',
                [victim],
              )
            ).rows[0].count,
            0,
            'No preview is created for revoked authority.',
          );
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM cc.device_update_preview_targets t
                 JOIN cc.device_update_previews p ON p.preview_id=t.preview_id
                 WHERE p.created_by=$1`,
                [victim],
              )
            ).rows[0].count,
            0,
            'No target is created for revoked authority.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending;
          await Promise.allSettled([
            holder.end(),
            caller.end(),
            observer.end(),
          ]);
          await removePrincipal(victim);
        }
      },
    );

    // U6 (four fields): a preview sets two text fields on six devices and confirms each field row.
    const insertFieldDevice = async (id, { user = null, notes = null } = {}) =>
      await migrator.query(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
           annotated_location,annotated_user,notes,status,last_entity_sync,removed_at)
         VALUES($1,$2,$3,'U6 model',$4,'/U6 School',NULL,$5,$6,'ACTIVE',clock_timestamp(),NULL)
         ON CONFLICT(customer_id,device_id) DO UPDATE SET annotated_user=EXCLUDED.annotated_user,
           notes=EXCLUDED.notes,removed_at=NULL,last_entity_sync=clock_timestamp()`,
        [customer, id, `SN-${id}`, `AT-${id}`, user, notes],
      );
    const u6Devices = ['u6-a', 'u6-b', 'u6-c', 'u6-d', 'u6-e', 'u6-f'];
    let twoFieldPreview;
    await check(
      'U6 a two-field preview answers six eligible devices and eleven field changes',
      async () => {
        for (const id of u6Devices)
          await insertFieldDevice(id, { user: 'Old user' });
        // The sixth device already holds the Notes value, so one of its two rows is unchanged.
        await insertFieldDevice('u6-f', { user: 'Old user', notes: 'Room 12' });
        fresh(u6Devices);
        twoFieldPreview = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'notes', mode: 'replace', value: 'Room 12' },
            { field: 'annotatedUser', mode: 'replace', value: 'New user' },
          ],
        });
        assert.deepEqual(
          twoFieldPreview.changes,
          [
            { field: 'annotatedUser', mode: 'replace', value: 'New user' },
            { field: 'notes', mode: 'replace', value: 'Room 12' },
          ],
          'The answer orders the changes as the contract does.',
        );
        assert.equal(twoFieldPreview.selected, 6);
        assert.equal(twoFieldPreview.eligible, 6);
        assert.equal(twoFieldPreview.unchanged, 0);
        assert.equal(twoFieldPreview.excluded, 0);
        assert.equal(twoFieldPreview.fieldChanges, 11);
        const targets = (
          await migrator.query(
            'SELECT count(*)::integer AS count FROM cc.device_update_preview_targets WHERE preview_id=$1',
            [twoFieldPreview.previewId],
          )
        ).rows[0].count;
        assert.equal(targets, 6, 'One preview target per device.');
        const rows = (
          await migrator.query(
            `SELECT disposition,count(*)::integer AS count
             FROM cc.device_update_target_fields WHERE preview_id=$1
             GROUP BY disposition ORDER BY disposition`,
            [twoFieldPreview.previewId],
          )
        ).rows;
        assert.deepEqual(
          rows,
          [
            { disposition: 'eligible', count: 11 },
            { disposition: 'unchanged', count: 1 },
          ],
          'Six devices carry two field rows each, and twelve in total.',
        );
      },
    );

    await check(
      'U6 the targets page returns every field row once across cursors',
      async () => {
        const seen = new Set();
        let cursor;
        do {
          const page = await updates.targets(
            session,
            twoFieldPreview.previewId,
            undefined,
            cursor,
            5,
          );
          for (const target of page.targets) {
            const rowKey = `${target.deviceId}:${target.field}`;
            assert.equal(
              seen.has(rowKey),
              false,
              `The cursor repeated the row ${rowKey}.`,
            );
            seen.add(rowKey);
            assert.equal(
              target.disposition,
              target.deviceId === 'u6-f' && target.field === 'notes'
                ? 'unchanged'
                : 'eligible',
              `The row ${rowKey} holds its own disposition.`,
            );
            assert.equal(
              target.approvedValue,
              target.field === 'annotatedUser' ? 'New user' : 'Room 12',
              `The row ${rowKey} names the approved value of its field.`,
            );
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        assert.equal(
          seen.size,
          12,
          'Twelve field rows in twelve cursor steps.',
        );
      },
    );

    await check(
      'U6 an over-limit value answers 400 with the field label',
      async () => {
        const controller = new DeviceUpdatesController(
          new DevicesService(database, {}, {}),
          updates,
          {},
        );
        const contractKey = { gridId: 'devices', tabId: randomUUID() };
        const request = { session, correlationId: randomUUID() };
        const overLimit = [
          [
            'annotatedLocation',
            'x'.repeat(201),
            'Annotated location holds 1 to 200 characters.',
          ],
          [
            'annotatedUser',
            'x'.repeat(101),
            'Annotated user holds 1 to 100 characters.',
          ],
          ['notes', 'x'.repeat(501), 'Notes holds 1 to 500 characters.'],
        ];
        for (const [field, value, message] of overLimit)
          await assert.rejects(
            controller.preview(request, {
              ...contractKey,
              changes: [{ field, mode: 'replace', value }],
            }),
            (error) => {
              assert.equal(
                typeof error?.getStatus,
                'function',
                `The controller answered with ${error}`,
              );
              assert.equal(error.getStatus(), 400, `${field} answers 400.`);
              assert.deepEqual(error.getResponse(), {
                reason: 'invalid-change',
                message,
              });
              return true;
            },
            `The controller refuses ${field}.`,
          );
        // A supplementary character counts once. One hundred preview; one hundred and one refuse.
        const supplementary = '\u{1D306}'.repeat(100);
        const accepted = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedUser', mode: 'replace', value: supplementary },
          ],
        });
        assert.equal(accepted.fieldChanges, 6);
        await assert.rejects(
          controller.preview(request, {
            ...contractKey,
            changes: [
              {
                field: 'annotatedUser',
                mode: 'replace',
                value: '\u{1D306}'.repeat(101),
              },
            ],
          }),
          (error) =>
            error.getStatus() === 400 &&
            error.getResponse().message ===
              'Annotated user holds 1 to 100 characters.',
          'The hundred-and-first code point answers 400.',
        );
      },
    );

    let twoFieldJob;
    await check(
      'U6 the confirmation writes six operations and eleven field rows',
      async () => {
        // The operation rows belong to the old path, which stays until card B10.
        const confirmed = await oldPathConfirm(twoFieldPreview);
        twoFieldJob = confirmed.jobId;
        assert.equal(confirmed.deviceCount, 6);
        assert.equal(
          confirmed.updateCount,
          6,
          'The receipt counts devices, not field rows.',
        );
        const operations = (
          await migrator.query(
            'SELECT count(*)::integer AS count FROM cc.device_update_operations WHERE job_id=$1',
            [twoFieldJob],
          )
        ).rows[0].count;
        assert.equal(operations, 6, 'One operation per device.');
        const rows = (
          await migrator.query(
            `SELECT field,count(*)::integer AS count FROM cc.device_update_operation_fields
             WHERE job_id=$1 GROUP BY field ORDER BY field`,
            [twoFieldJob],
          )
        ).rows;
        assert.deepEqual(
          rows,
          [
            { field: 'annotatedUser', count: 6 },
            { field: 'notes', count: 5 },
          ],
          'Eleven field rows in total.',
        );
        const request = (
          await migrator.query(
            `SELECT requested_value FROM cc.device_update_operation_fields
             WHERE job_id=$1 AND field='annotatedUser' ORDER BY operation_number LIMIT 1`,
            [twoFieldJob],
          )
        ).rows[0].requested_value;
        assert.equal(request, 'New user');
        const operation = (
          await migrator.query(
            `SELECT baseline_value,requested_value FROM cc.device_update_operations
             WHERE job_id=$1 ORDER BY operation_number LIMIT 1`,
            [twoFieldJob],
          )
        ).rows[0];
        assert.deepEqual(
          operation,
          { baseline_value: null, requested_value: null },
          'The operation keeps no value of its own.',
        );
      },
    );

    await check(
      'U6 a version one preview answers 409 preview-changed',
      async () => {
        const previewId = randomUUID();
        await migrator.query(
          `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
             permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
             field_changes,manifest_digest,expires_at)
           VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,
             'annotated-location',1,1,1,0,0,1,$6,clock_timestamp()+interval '10 minutes')`,
          [
            previewId,
            customer,
            actor,
            session.identity.permissionVersion,
            generation,
            'b'.repeat(64),
          ],
        );
        await migrator.query(
          `INSERT INTO cc.device_update_changes(preview_id,field,mode,value)
           VALUES($1,'annotatedLocation','replace','Room 12')`,
          [previewId],
        );
        await rejects(
          updates.confirm(session, current, previewId, {
            manifestDigest: 'b'.repeat(64),
            acknowledged: true,
          }),
          'preview-changed',
          409,
        );
        const job = (
          await migrator.query(
            'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
            [previewId],
          )
        ).rows[0].job_id;
        assert.equal(job, null, 'The refused confirmation creates no job.');
      },
    );

    // IB4 (addendum section 2): an edit list freezes a value per device, and confirmation copies
    // each row's own request and baseline into the operation field rows.
    const insertEditDevice = async (
      id,
      { location = null, user = null, notes = null, tag = `AT-${id}` } = {},
    ) =>
      await migrator.query(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
           annotated_location,annotated_user,notes,status,last_entity_sync,removed_at)
         VALUES($1,$2,$3,'IB4 model',$4,'/IB4 School',$5,$6,$7,'ACTIVE',clock_timestamp(),NULL)
         ON CONFLICT(customer_id,device_id) DO UPDATE SET annotated_location=EXCLUDED.annotated_location,
           annotated_user=EXCLUDED.annotated_user,notes=EXCLUDED.notes,asset_tag=EXCLUDED.asset_tag,
           removed_at=NULL,last_entity_sync=clock_timestamp()`,
        [customer, id, `SN-${id}`, tag, location, user, notes],
      );
    const editTarget = (ordinal, deviceId, fields) => ({
      ordinal,
      deviceId,
      serialNumber: `SN-${deviceId}`,
      orgUnitPath: '/IB4 School',
      observedAt: null,
      disposition: fields.some((field) => field.disposition === 'conflict')
        ? 'conflict'
        : fields.some((field) => field.disposition === 'eligible')
          ? 'eligible'
          : 'unchanged',
      exclusionReason: null,
      fields,
    });
    const editRow = (
      field,
      requestedValue,
      observedValue,
      baselineValue,
      disposition = 'eligible',
    ) => ({
      field,
      requestedValue,
      observedValue,
      baselineValue,
      disposition,
    });
    const createEditPreview = async (targets) => {
      const digest = manifestDigest(targets);
      const result = (
        await database.connection.query(
          `SELECT cc.create_device_update_preview($1::uuid,$2::integer,$3::text,$4::integer,
            $5::text,$6::jsonb,$7::text,$8::jsonb,$9::integer) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            customer,
            generation,
            'annotated-location',
            null,
            digest,
            JSON.stringify(targetDocument(targets)),
            // The preview lifetime that the API requests (15 minutes).
            15,
          ],
        )
      ).rows[0].result;
      return { result, digest };
    };
    const storedPreview = async (previewId) =>
      (
        await migrator.query(
          'SELECT * FROM cc.device_update_previews WHERE preview_id=$1',
          [previewId],
        )
      ).rows[0];

    await check(
      'IB4 an edit list freezes a request and a baseline per device and row',
      async () => {
        await insertEditDevice('ib4-a', { location: 'Old A' });
        await insertEditDevice('ib4-b', { location: 'Old B', tag: 'IB4-OLD' });
        const targets = [
          editTarget(0, 'ib4-a', [
            editRow('annotatedLocation', 'Room A', 'Old A', 'Old A'),
            editRow('notes', 'Note A', null, null),
          ]),
          editTarget(1, 'ib4-b', [
            editRow('annotatedAssetId', 'IB4-TAG-B', 'IB4-OLD', 'IB4-OLD'),
            editRow('annotatedLocation', 'Room B', 'Old B', 'Old B'),
          ]),
        ];
        const { result, digest } = await createEditPreview(targets);
        assert.equal(result.outcome, 'created');
        const preview = await storedPreview(result.preview.preview_id);
        assert.equal(
          preview.action_version,
          3,
          'An update preview runs version 3.',
        );
        assert.equal(preview.selected, 2);
        assert.equal(preview.eligible, 2);
        assert.equal(preview.conflicts, 0);
        assert.equal(
          preview.field_changes,
          4,
          'The count covers eligible rows.',
        );
        assert.equal(
          preview.manifest_digest,
          digest,
          'The preview freezes the digest of its rows.',
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_changes WHERE preview_id=$1',
              [preview.preview_id],
            )
          ).rows[0].count,
          0,
          'An edit list stores no selection change row.',
        );
        const rows = (
          await migrator.query(
            `SELECT t.device_id,f.field,f.requested_value,f.observed_value,f.baseline_value,f.disposition
             FROM cc.device_update_target_fields f
             JOIN cc.device_update_preview_targets t
               ON t.preview_id=f.preview_id AND t.ordinal=f.ordinal
             WHERE f.preview_id=$1
             ORDER BY t.ordinal,array_position(ARRAY['annotatedLocation','annotatedAssetId',
               'annotatedUser','notes','orgUnitPath']::text[],f.field)`,
            [preview.preview_id],
          )
        ).rows;
        assert.deepEqual(rows, [
          {
            device_id: 'ib4-a',
            field: 'annotatedLocation',
            requested_value: 'Room A',
            observed_value: 'Old A',
            baseline_value: 'Old A',
            disposition: 'eligible',
          },
          {
            device_id: 'ib4-a',
            field: 'notes',
            requested_value: 'Note A',
            observed_value: null,
            baseline_value: null,
            disposition: 'eligible',
          },
          {
            device_id: 'ib4-b',
            field: 'annotatedLocation',
            requested_value: 'Room B',
            observed_value: 'Old B',
            baseline_value: 'Old B',
            disposition: 'eligible',
          },
          {
            device_id: 'ib4-b',
            field: 'annotatedAssetId',
            requested_value: 'IB4-TAG-B',
            observed_value: 'IB4-OLD',
            baseline_value: 'IB4-OLD',
            disposition: 'eligible',
          },
        ]);
        // The manifest adds the field rows and their values to every target.
        const manifest = (
          await database.connection.query(
            'SELECT cc.read_device_update_preview_manifest($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [
              session.identity.id,
              session.identity.permissionVersion,
              customer,
              preview.preview_id,
            ],
          )
        ).rows[0].result;
        assert.equal(manifest.outcome, 'manifest');
        assert.equal(manifest.manifest.preview.conflicts, 0);
        assert.deepEqual(manifest.manifest.targets[0].fields, [
          {
            field: 'annotatedLocation',
            requestedValue: 'Room A',
            observedValue: 'Old A',
            baselineValue: 'Old A',
            disposition: 'eligible',
          },
          {
            field: 'notes',
            requestedValue: 'Note A',
            observedValue: null,
            baselineValue: null,
            disposition: 'eligible',
          },
        ]);
        const confirmed = await oldPathConfirm(preview);
        assert.equal(confirmed.deviceCount, 2);
        const fields = (
          await migrator.query(
            `SELECT o.device_id,o.operation_number,f.field,f.requested_value,f.baseline_value
             FROM cc.device_update_operation_fields f
             JOIN cc.device_update_operations o
               ON o.job_id=f.job_id AND o.operation_number=f.operation_number
             WHERE f.job_id=$1
             ORDER BY o.operation_number,array_position(ARRAY['annotatedLocation','annotatedAssetId',
               'annotatedUser','notes','orgUnitPath']::text[],f.field)`,
            [confirmed.jobId],
          )
        ).rows;
        assert.deepEqual(fields, [
          {
            device_id: 'ib4-a',
            operation_number: 1,
            field: 'annotatedLocation',
            requested_value: 'Room A',
            baseline_value: 'Old A',
          },
          {
            device_id: 'ib4-a',
            operation_number: 1,
            field: 'notes',
            requested_value: 'Note A',
            baseline_value: null,
          },
          {
            device_id: 'ib4-b',
            operation_number: 2,
            field: 'annotatedLocation',
            requested_value: 'Room B',
            baseline_value: 'Old B',
          },
          {
            device_id: 'ib4-b',
            operation_number: 2,
            field: 'annotatedAssetId',
            requested_value: 'IB4-TAG-B',
            baseline_value: 'IB4-OLD',
          },
        ]);
      },
    );

    await check(
      'IB4 a conflict preview answers preview-conflict and creates no job',
      async () => {
        await insertEditDevice('ib4-c', { location: 'Old C' });
        const targets = [
          editTarget(0, 'ib4-c', [
            // Google holds a value that differs from both the baseline and the request.
            editRow(
              'annotatedLocation',
              'Room C',
              'Someone else',
              'Old C',
              'conflict',
            ),
          ]),
        ];
        const { result, digest } = await createEditPreview(targets);
        assert.equal(result.outcome, 'created');
        const preview = await storedPreview(result.preview.preview_id);
        assert.equal(preview.conflicts, 1);
        assert.equal(preview.eligible, 0);
        assert.equal(preview.selected, 1);
        // The manifest answers the conflict before the route stores an artifact.
        const manifest = (
          await database.connection.query(
            'SELECT cc.read_device_update_preview_manifest($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [
              session.identity.id,
              session.identity.permissionVersion,
              customer,
              preview.preview_id,
            ],
          )
        ).rows[0].result;
        assert.deepEqual(manifest, { outcome: 'preview-conflict' });
        const recorder = recordingStorage();
        await rejects(
          new DeviceUpdates(
            database,
            cache,
            confirmationsFor(database, recorder.storage),
          ).confirm(session, current, preview.preview_id, {
            manifestDigest: digest,
            acknowledged: true,
          }),
          'preview-conflict',
          409,
        );
        const after = await storedPreview(preview.preview_id);
        assert.equal(after.job_id, null, 'A conflict preview creates no job.');
        assert.equal(
          (
            await migrator.query(
              `SELECT count(*)::integer AS count FROM cc.jobs j
               JOIN cc.device_update_previews p ON p.job_id=j.job_id
               WHERE p.preview_id=$1`,
              [preview.preview_id],
            )
          ).rows[0].count,
          0,
        );
        assert.equal(
          recorder.stored.length,
          0,
          'A conflict preview stores no artifact.',
        );
      },
    );

    await check(
      'IB4 a version two preview answers 409 preview-changed',
      async () => {
        await insertEditDevice('ib4-d', { location: 'Old D' });
        const targets = [
          editTarget(0, 'ib4-d', [
            editRow('annotatedLocation', 'Room D', 'Old D', 'Old D'),
          ]),
        ];
        const { result, digest } = await createEditPreview(targets);
        const preview = await storedPreview(result.preview.preview_id);
        await migrator.query(
          'UPDATE cc.device_update_previews SET action_version=2 WHERE preview_id=$1',
          [preview.preview_id],
        );
        try {
          const recorder = recordingStorage();
          await rejects(
            new DeviceUpdates(
              database,
              cache,
              confirmationsFor(database, recorder.storage),
            ).confirm(session, current, preview.preview_id, {
              manifestDigest: digest,
              acknowledged: true,
            }),
            'preview-changed',
            409,
          );
          assert.equal(
            recorder.stored.length,
            0,
            'A version two preview stores no artifact.',
          );
          assert.equal(
            (await storedPreview(preview.preview_id)).job_id,
            null,
            'A version two preview creates no job.',
          );
        } finally {
          await migrator.query(
            'UPDATE cc.device_update_previews SET action_version=3 WHERE preview_id=$1',
            [preview.preview_id],
          );
        }
      },
    );

    // IB5 (addendum section 6): the duplicate Asset tag warning reads the frozen targets and the
    // inventory through the devices_asset index, and it never blocks the save.
    const freshRows = async (ids) =>
      (
        await database.connection.query(
          `SELECT device_id,serial_number,org_unit_path,asset_tag,annotated_location,
             annotated_user,notes,removed_at,last_entity_sync
           FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])
           ORDER BY device_id`,
          [customer, ids],
        )
      ).rows;
    const editAsset = (deviceId, value, baselineValue) => ({
      deviceId,
      field: 'annotatedAssetId',
      mode: 'replace',
      value,
      baselineValue,
    });

    await check(
      'IB5 a request equal to another device Asset tag names that serial number',
      async () => {
        await insertEditDevice('ib5-a', { tag: 'IB5-A' });
        await insertEditDevice('ib5-b', { tag: 'IB5-DUP' });
        const preview = await updates.editPreview(
          session,
          current,
          { edits: [editAsset('ib5-a', 'IB5-DUP', 'IB5-A')] },
          await freshRows(['ib5-a']),
        );
        assert.equal(preview.eligible, 1);
        const page = await updates.targets(
          session,
          preview.previewId,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((target) => [
            target.deviceId,
            target.field,
            target.disposition,
            target.duplicateSerialNumber,
          ]),
          [['ib5-a', 'annotatedAssetId', 'eligible', 'SN-ib5-b']],
        );
      },
    );

    await check('IB5 a swap of two Asset tags names none', async () => {
      await insertEditDevice('ib5-c', { tag: 'IB5-C' });
      await insertEditDevice('ib5-d', { tag: 'IB5-D' });
      const preview = await updates.editPreview(
        session,
        current,
        {
          edits: [
            editAsset('ib5-c', 'IB5-D', 'IB5-C'),
            editAsset('ib5-d', 'IB5-C', 'IB5-D'),
          ],
        },
        await freshRows(['ib5-c', 'ib5-d']),
      );
      const page = await updates.targets(
        session,
        preview.previewId,
        undefined,
        undefined,
        100,
      );
      assert.deepEqual(
        page.targets.map((target) => [
          target.deviceId,
          target.duplicateSerialNumber,
        ]),
        [
          ['ib5-c', null],
          ['ib5-d', null],
        ],
        'Each device leaves the tag that the other one takes.',
      );
    });

    await check(
      'IB5 a device that this preview moves away holds no duplicate',
      async () => {
        await insertEditDevice('ib5-e', { tag: 'IB5-E' });
        await insertEditDevice('ib5-f', { tag: 'IB5-SHARED' });
        const preview = await updates.editPreview(
          session,
          current,
          {
            edits: [
              editAsset('ib5-e', 'IB5-SHARED', 'IB5-E'),
              editAsset('ib5-f', 'IB5-OTHER', 'IB5-SHARED'),
            ],
          },
          await freshRows(['ib5-e', 'ib5-f']),
        );
        const page = await updates.targets(
          session,
          preview.previewId,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((target) => [
            target.deviceId,
            target.duplicateSerialNumber,
          ]),
          [
            ['ib5-e', null],
            ['ib5-f', null],
          ],
          'ib5-f holds no IB5-SHARED tag after this save.',
        );
      },
    );
  } finally {
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
    await migrator.query(
      'UPDATE cc.google_connection SET generation=$2 WHERE customer_id=$1',
      [customer, generation],
    );
    await cleanup().catch(() => undefined);
    await artifactStore.close().catch(() => undefined);
    await rm(artifactDirectory, { recursive: true, force: true });
  }
  if (failures.length)
    throw new Error(`Device update checks failed: ${failures.join(' | ')}`);
  return results;
}
