import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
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
      resolve(process.cwd(), 'api/src/app/entity-kit/entity-selection.ts'),
    ).href
  );
  const query = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/devices/device-query.ts'))
      .href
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
  const startModule = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/jobs/job-start.ts')).href
  );
  const previewFiles = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/device-preview-files.ts'),
    ).href
  );
  const userPreviewFiles = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/users/user-preview-files.ts'),
    ).href
  );
  return {
    DeviceUpdates: updates.DeviceUpdates,
    DeviceWriteConfirm: confirm.DeviceWriteConfirm,
    DevicePreviewFiles: previewFiles.DevicePreviewFiles,
    UserPreviewFiles: userPreviewFiles.UserPreviewFiles,
    devicePreviewJobId: previewFiles.devicePreviewJobId,
    JobPlanner: plannerModule.JobPlanner,
    JobStart: startModule.JobStart,
    manifestDigest: updates.manifestDigest,
    targetDocument: updates.targetDocument,
    selectionStorageKey: selection.selectionStorageKey,
    deviceDescriptor: query.deviceDescriptor,
    requireDeviceUpdateActions: actions.requireDeviceUpdateActions,
    authorizeAction: authorize.authorizeAction,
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
    DevicePreviewFiles,
    UserPreviewFiles,
    devicePreviewJobId,
    JobPlanner,
    JobStart,
    manifestDigest,
    targetDocument,
    selectionStorageKey,
    deviceDescriptor,
    requireDeviceUpdateActions,
    authorizeAction,
    createArtifactStore,
    DeviceUpdatesController,
    DevicesService,
    AuthService,
    DatabaseService,
  } = await load();
  const actor = randomUUID();
  const key = { gridId: 'devices', tabId: 'b3' };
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
  const createdArtifacts = new Set();
  // R1-F4: the real artifact store writes cc.artifacts and the filesystem, so the reference
  // protocol is tested against both instead of a Map. Card B9c stages the job files here, inside
  // the confirmation transaction.
  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-b3-artifacts-'));
  await chmod(artifactDirectory, 0o700);
  const previewFilesStore = new UserPreviewFiles(artifactDirectory);
  const previews = new DevicePreviewFiles(previewFilesStore);
  /** The names of the preview folders that exist now, for a no-write assertion. */
  const previewFolders = async () =>
    (await readdir(join(artifactDirectory, 'previews')).catch(() => [])).sort();
  /** Read one frozen preview target file, or null when it is absent. */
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
  /** The files that the planner staged in this suite. */
  const stagings = [];
  const plannerStorage = {
    async storeJsonStreamWithin(client, source, maxBytes) {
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
  // The confirmation switch of slice 6a starts its job inside the transaction and launches it
  // after the commit. The orchestrator double answers one Kestra execution ID, so no flow runs.
  const jobStartFor = (target) =>
    new JobStart({
      database: target,
      orchestration: {
        startJobExecution: async () => `kestra-${randomUUID()}`,
      },
      location: artifactDirectory,
      installerBatchConcurrency: null,
      workflows: new Map([
        ['deviceUpdate', 'job_execution'],
        ['deviceSync', 'job_execution'],
      ]),
    });
  const confirmationsFor = (target, storage = plannerStorage) =>
    new DeviceWriteConfirm(
      target,
      new JobPlanner(storage),
      storage,
      jobStartFor(target),
      previews,
    );
  const updatesFor = (target, storage = plannerStorage) =>
    new DeviceUpdates(target, cache, confirmationsFor(target, storage), {
      previews,
      jobStart: jobStartFor(target),
    });
  const updates = updatesFor(database);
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
        const frozen = await previews.summary(preview.previewId);
        assert.equal(frozen?.selected, 4);
        assert.deepEqual(
          frozen?.targetFiles.map((file) => [
            file.ordinal,
            file.count,
            file.eligible,
            file.unchanged,
            file.excluded,
            file.conflicts,
          ]),
          [[0, 4, 2, 1, 1, 0]],
        );
        const rows = await targetFile(preview.previewId);
        assert.equal(rows.length, 4);
        assert.deepEqual(
          rows.map((target) => [target.deviceId, target.disposition]),
          [
            ['b3-a', 'eligible'],
            ['b3-b', 'eligible'],
            ['b3-c', 'unchanged'],
            ['b3-removed', 'excluded'],
          ],
          'The target file keeps every selected device in ordinal order.',
        );
        for (const table of [
          'cc.device_update_previews',
          'cc.device_update_changes',
          'cc.device_update_preview_targets',
          'cc.device_update_target_fields',
        ])
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM ${table} WHERE preview_id=$1`,
                [preview.previewId],
              )
            ).rows[0].count,
            0,
            `${table} holds no preview row.`,
          );
      },
    );

    await check(
      'B3c the API confirmation creates one accepted deviceUpdate job and links its preview',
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
        // Slice 6a: the confirmation creates a new-model job, links the preview, and starts the
        // generic execution workflow. It writes no job batch, so the tick and the dispatcher leave
        // the row alone (slice 5 ruling 2).
        const job = (
          await migrator.query(
            `SELECT j.status,j.kind,j.type,j.workflow,j.target_count,j.batch_count,j.batch_size,
              j.action,
              (SELECT count(*)::integer FROM cc.job_batches b WHERE b.job_id=j.job_id) AS batches
            FROM cc.jobs j WHERE j.job_id=$1`,
            [confirmed.receipt.jobId],
          )
        ).rows[0];
        assert.deepEqual(job, {
          status: 'accepted',
          kind: 'device-update',
          type: 'deviceUpdate',
          workflow: 'job_execution',
          target_count: 1,
          batch_count: null,
          batch_size: 500,
          action: 'annotated-location',
          batches: 0,
        });
        assert.equal(
          confirmed.receipt.jobId,
          devicePreviewJobId(other.previewId),
          'The derived job ID fences the preview to one job.',
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_previews WHERE preview_id=$1',
              [other.previewId],
            )
          ).rows[0].count,
          0,
          'The confirmation writes no preview row.',
        );
        // The stateless preview keeps its frozen target file for the confirmation read.
        assert.equal((await targetFile(other.previewId)).length, 1);
      },
    );

    await check(
      'B3 the confirmation writes the jobConfig of the eligible targets',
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
        // Slice 6a replaces the manifest artifact with the jobConfig of design 5.3. The file holds
        // the eligible targets and their before and requested values (guard G13), and it stays.
        const config = JSON.parse(
          await readFile(
            join(
              artifactDirectory,
              'jobs',
              confirmed.receipt.jobId,
              'jobConfig.json',
            ),
            'utf8',
          ),
        );
        assert.equal(config.type, 'deviceUpdate');
        assert.equal(config.jobId, confirmed.receipt.jobId);
        assert.equal(config.customerId, customer);
        assert.equal(config.createdBy, actor);
        assert.equal(config.batchSize, 500);
        assert.equal(config.options.action, 'annotated-location');
        assert.equal(config.options.roundSize, 250);
        assert.deepEqual(config.data.devices, [
          {
            'b3-a': {
              annotatedLocation: { before: null, requested: 'Room 12' },
            },
          },
        ]);
        assert.equal(
          (
            await stat(
              join(
                artifactDirectory,
                'jobs',
                confirmed.receipt.jobId,
                'jobConfig.json',
              ),
            )
          ).isFile(),
          true,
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
      const targets = await targetFile(other.previewId);
      const summary = await previews.summary(other.previewId);
      const expiredId = randomUUID();
      await previews.write(expiredId, targets, {
        ...summary,
        previewId: expiredId,
        preparedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      await rejects(
        updates.previewById(session, expiredId),
        'preview-expired',
        410,
      );
      await rejects(
        updates.confirm(session, current, expiredId, {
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
        const foldersBefore = await previewFolders();
        selections.set(selectionKey, raw({ additions: ['b3-missing'] }));
        await rejects(
          updates.preview(session, current, {
            ...key,
            changes: [{ field: 'annotatedLocation', mode: 'clear' }],
          }),
          'nothing-selected',
          422,
        );
        assert.deepEqual(
          await previewFolders(),
          foldersBefore,
          'An empty resolution creates no preview folder.',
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
            updatesFor(database, recorder.storage).confirm(
              sessionFor(actor, 2),
              current,
              other.previewId,
              {
                manifestDigest: other.manifestDigest,
                acknowledged: true,
              },
            ),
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
                'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
                [devicePreviewJobId(other.previewId)],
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
        const original = await previews.summary(other.previewId);
        const originalTargets = await targetFile(other.previewId);
        const changedId = randomUUID();
        await previews.write(changedId, originalTargets, {
          ...original,
          previewId: changedId,
          actionVersion: 1,
        });
        const recorder = recordingStorage();
        await rejects(
          updatesFor(database, recorder.storage).confirm(
            session,
            current,
            changedId,
            {
              manifestDigest: other.manifestDigest,
              acknowledged: true,
            },
          ),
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
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(changedId)],
            )
          ).rows[0].count,
          0,
          'A changed action version creates no job.',
        );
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

    await check(
      'B3 a job file failure answers 503 and leaves the accepted row without an execution',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        // Slice 5 ruling 7: the jobConfig write follows the commit, so a failed write answers 503
        // and the row keeps no execution. A repeated confirmation answers `existing`.
        const failingStart = new JobStart({
          database,
          orchestration: {
            startJobExecution: async () => `kestra-${randomUUID()}`,
          },
          location: artifactDirectory,
          installerBatchConcurrency: null,
          workflows: new Map([['deviceUpdate', 'job_execution']]),
          store: async () => ({
            writeJson: async () => {
              throw new Error('The job store is unavailable.');
            },
          }),
        });
        const failing = new DeviceUpdates(
          database,
          cache,
          new DeviceWriteConfirm(
            database,
            new JobPlanner(plannerStorage),
            plannerStorage,
            failingStart,
            previews,
          ),
          { previews, jobStart: failingStart },
        );
        const before = (
          await migrator.query(
            'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
            [actor],
          )
        ).rows[0].count;
        await rejects(
          failing.confirm(session, current, other.previewId, {
            manifestDigest: other.manifestDigest,
            acknowledged: true,
          }),
          'job-store-unavailable',
          503,
        );
        const job = (
          await migrator.query(
            `SELECT j.status,(SELECT count(*)::integer FROM cc.job_executions e
              WHERE e.job_id=j.job_id) AS executions
             FROM cc.jobs j WHERE j.job_id=$1`,
            [devicePreviewJobId(other.previewId)],
          )
        ).rows[0];
        assert.deepEqual(job, { status: 'accepted', executions: 0 });
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
              [actor],
            )
          ).rows[0].count,
          before + 1,
          'The committed row stays, and it starts no second job.',
        );
      },
    );

    await check(
      'B3 the runtime role cannot insert or update a preview or job table',
      async () => {
        const tables = [
          'cc.device_update_previews',
          'cc.device_update_preview_targets',
          'cc.jobs',
          'cc.device_update_jobs',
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
        const limitedSelectionKey = selectionStorageKey(
          deviceDescriptor,
          limited,
          controllerKey,
        );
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
        const foldersBefore = await previewFolders();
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
          assert.deepEqual(
            await previewFolders(),
            foldersBefore,
            'The refused request creates no preview folder.',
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
        const revoked = updatesFor(database, recorder.storage);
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
      'B3 a grant lost after the preview creates no job and no file',
      async () => {
        fresh(['b3-a']);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        // The begin check reads the grant again after the preview, so a lost grant refuses the
        // confirmation before `cc.create_job` writes the row or the jobConfig file.
        const recorder = recordingStorage();
        await migrator.query(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
          [actor],
        );
        try {
          await rejects(
            updatesFor(database, recorder.storage).confirm(
              session,
              current,
              other.previewId,
              {
                manifestDigest: other.manifestDigest,
                acknowledged: true,
              },
            ),
            'permission-changed',
            409,
          );
          assert.equal(
            recorder.stored.length,
            0,
            'A lost grant stages no job file.',
          );
          assert.equal(
            (
              await migrator.query(
                'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
                [devicePreviewJobId(other.previewId)],
              )
            ).rows[0].count,
            0,
          );
        } finally {
          await migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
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
          const one = updatesFor(databaseFor(left));
          const two = updatesFor(databaseFor(right));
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
            first.receipt.jobId,
            devicePreviewJobId(other.previewId),
          );
          assert.equal(
            (
              await migrator.query(
                'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
                [devicePreviewJobId(other.previewId)],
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
          pending = updatesFor(databaseFor(caller))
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
          assert.equal(
            (
              await migrator.query(
                `SELECT count(*)::integer AS count FROM pg_locks
                 WHERE pid=$1 AND locktype='advisory' AND NOT granted`,
                [callerPid],
              )
            ).rows[0].count,
            1,
            'The confirmation waits on the global advisory lock.',
          );
          const jobFree = await observer
            .query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE NOWAIT', [
              devicePreviewJobId(other.previewId),
            ])
            .then(
              () => true,
              (error) => error.code,
            );
          assert.equal(
            jobFree,
            true,
            'The confirmation holds no job row while it waits for the access lock.',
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
            'The confirmation holds no principal row while it waits.',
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
          pending = updatesFor(databaseFor(caller))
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
        const victimKey = selectionStorageKey(deviceDescriptor, victim, key);
        selections.set(victimKey, raw({ additions: ['b3-a'] }));
        const foldersBefore = await previewFolders();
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
          pending = updatesFor(databaseFor(caller))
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
          assert.deepEqual(
            await previewFolders(),
            foldersBefore,
            'No preview folder is created for revoked authority.',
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
        const frozen = await previews.summary(twoFieldPreview.previewId);
        assert.deepEqual(
          frozen?.targetFiles.map((file) => [
            file.count,
            file.eligible,
            file.unchanged,
          ]),
          [[6, 11, 1]],
          'Six devices carry two field rows each, and twelve in total.',
        );
        const targets = await targetFile(twoFieldPreview.previewId);
        assert.equal(targets.length, 6, 'One preview target per device.');
        const fieldCounts = { eligible: 0, unchanged: 0 };
        for (const target of targets)
          for (const field of target.fields)
            fieldCounts[field.disposition] += 1;
        assert.deepEqual(fieldCounts, { eligible: 11, unchanged: 1 });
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

    await check(
      'U6 a version one preview answers 409 preview-changed',
      async () => {
        fresh(u6Devices);
        const other = await updates.preview(session, current, {
          ...key,
          changes: [
            { field: 'annotatedLocation', mode: 'replace', value: 'Room 12' },
          ],
        });
        const original = await previews.summary(other.previewId);
        const originalTargets = await targetFile(other.previewId);
        const versionOneId = randomUUID();
        await previews.write(versionOneId, originalTargets, {
          ...original,
          previewId: versionOneId,
          actionVersion: 1,
        });
        await rejects(
          updates.confirm(session, current, versionOneId, {
            manifestDigest: other.manifestDigest,
            acknowledged: true,
          }),
          'preview-changed',
          409,
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(versionOneId)],
            )
          ).rows[0].count,
          0,
          'The refused confirmation creates no job.',
        );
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
    await check(
      'IB4 an edit list freezes a request and a baseline per device and row',
      async () => {
        await insertEditDevice('ib4-a', { location: 'Old A' });
        await insertEditDevice('ib4-b', { location: 'Old B', tag: 'IB4-OLD' });
        const preview = await updates.editPreview(session, current, {
          edits: [
            {
              deviceId: 'ib4-a',
              field: 'annotatedLocation',
              mode: 'replace',
              value: 'Room A',
              baselineValue: 'Old A',
            },
            {
              deviceId: 'ib4-a',
              field: 'notes',
              mode: 'replace',
              value: 'Note A',
              baselineValue: null,
            },
            {
              deviceId: 'ib4-b',
              field: 'annotatedAssetId',
              mode: 'replace',
              value: 'IB4-TAG-B',
              baselineValue: 'IB4-OLD',
            },
            {
              deviceId: 'ib4-b',
              field: 'annotatedLocation',
              mode: 'replace',
              value: 'Room B',
              baselineValue: 'Old B',
            },
          ],
        });
        const summary = await previews.summary(preview.previewId);
        assert.equal(summary?.action, 'annotated-location');
        assert.equal(
          summary?.actionVersion,
          3,
          'An update preview runs version 3.',
        );
        assert.equal(summary?.selected, 2);
        assert.equal(summary?.eligible, 2);
        assert.equal(summary?.conflicts, 0);
        assert.equal(
          summary?.fieldChanges,
          4,
          'The count covers eligible rows.',
        );
        assert.equal(
          summary?.changes,
          null,
          'An edit list stores no selection change row.',
        );
        const rows = await targetFile(preview.previewId);
        assert.equal(
          preview.manifestDigest,
          manifestDigest(rows),
          'The preview freezes the digest of its rows.',
        );
        assert.deepEqual(
          rows.map((target) => ({
            deviceId: target.deviceId,
            disposition: target.disposition,
            fields: target.fields,
          })),
          [
            {
              deviceId: 'ib4-a',
              disposition: 'eligible',
              fields: [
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
              ],
            },
            {
              deviceId: 'ib4-b',
              disposition: 'eligible',
              fields: [
                {
                  field: 'annotatedLocation',
                  requestedValue: 'Room B',
                  observedValue: 'Old B',
                  baselineValue: 'Old B',
                  disposition: 'eligible',
                },
                {
                  field: 'annotatedAssetId',
                  requestedValue: 'IB4-TAG-B',
                  observedValue: 'IB4-OLD',
                  baselineValue: 'IB4-OLD',
                  disposition: 'eligible',
                },
              ],
            },
          ],
        );
        assert.ok(
          rows.every((target) => typeof target.observedAt === 'string'),
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.device_update_changes WHERE preview_id=$1',
              [preview.previewId],
            )
          ).rows[0].count,
          0,
          'An edit list writes no PostgreSQL preview row.',
        );
      },
    );

    await check(
      'IB4 a conflict preview answers preview-conflict and creates no job',
      async () => {
        await insertEditDevice('ib4-c', { location: 'Someone else' });
        const preview = await updates.editPreview(session, current, {
          edits: [
            {
              deviceId: 'ib4-c',
              field: 'annotatedLocation',
              mode: 'replace',
              value: 'Room C',
              baselineValue: 'Old C',
            },
          ],
        });
        assert.equal(preview.conflicts, 1);
        assert.equal(preview.eligible, 0);
        assert.equal(preview.selected, 1);
        const recorder = recordingStorage();
        await rejects(
          updatesFor(database, recorder.storage).confirm(
            session,
            current,
            preview.previewId,
            {
              manifestDigest: preview.manifestDigest,
              acknowledged: true,
            },
          ),
          'preview-conflict',
          409,
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(preview.previewId)],
            )
          ).rows[0].count,
          0,
          'A conflict preview creates no job.',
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
        const preview = await updates.editPreview(session, current, {
          edits: [
            {
              deviceId: 'ib4-d',
              field: 'annotatedLocation',
              mode: 'replace',
              value: 'Room D',
              baselineValue: 'Old D',
            },
          ],
        });
        const original = await previews.summary(preview.previewId);
        const originalTargets = await targetFile(preview.previewId);
        const versionTwoId = randomUUID();
        await previews.write(versionTwoId, originalTargets, {
          ...original,
          previewId: versionTwoId,
          actionVersion: 2,
        });
        const recorder = recordingStorage();
        await rejects(
          updatesFor(database, recorder.storage).confirm(
            session,
            current,
            versionTwoId,
            {
              manifestDigest: preview.manifestDigest,
              acknowledged: true,
            },
          ),
          'preview-changed',
          409,
        );
        assert.equal(
          recorder.stored.length,
          0,
          'A version two preview stores no artifact.',
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(versionTwoId)],
            )
          ).rows[0].count,
          0,
          'A version two preview creates no job.',
        );
      },
    );

    // IB5 (addendum section 6): the duplicate Asset tag warning reads the frozen targets and the
    // inventory through the devices_asset index, and it never blocks the save.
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
        const preview = await updates.editPreview(session, current, {
          edits: [editAsset('ib5-a', 'IB5-DUP', 'IB5-A')],
        });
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
      const preview = await updates.editPreview(session, current, {
        edits: [
          editAsset('ib5-c', 'IB5-D', 'IB5-C'),
          editAsset('ib5-d', 'IB5-C', 'IB5-D'),
        ],
      });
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
        const preview = await updates.editPreview(session, current, {
          edits: [
            editAsset('ib5-e', 'IB5-SHARED', 'IB5-E'),
            editAsset('ib5-f', 'IB5-OTHER', 'IB5-SHARED'),
          ],
        });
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
