import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';
import { clearJobs } from './job-cleanup.mjs';
import { clearAccessRows } from './access-cleanup.mjs';

// The controllers and their Nest services carry decorators. Transform only those modules, as the
// step 4 integration check does. Every other module keeps the default loader.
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
  const module = (path) =>
    import(pathToFileURL(resolve(process.cwd(), path)).href);
  const actions = await module('api/src/app/devices/device-actions.ts');
  const guards = await module('api/src/app/devices/device-updates-actions.ts');
  const selection = await module('api/src/app/entity-kit/entity-selection.ts');
  const query = await module('api/src/app/devices/device-query.ts');
  const controller = await module(
    'api/src/app/devices/device-actions.controller.ts',
  );
  const security = await module('api/src/app/security.ts');
  const devices = await module('api/src/app/devices/devices.service.ts');
  const auth = await module('api/src/app/auth/auth.service.ts');
  const database = await module('api/src/app/database/database.service.ts');
  const confirm = await module('api/src/app/devices/device-write-confirm.ts');
  const start = await module('api/src/app/jobs/job-start.ts');
  const files = await module('libs/job-files/src/index.ts');
  const previewFiles = await module(
    'api/src/app/devices/device-preview-files.ts',
  );
  const userPreviewFiles = await module(
    'api/src/app/users/user-preview-files.ts',
  );
  return {
    DeviceActions: actions.DeviceActions,
    DeviceWriteConfirm: confirm.DeviceWriteConfirm,
    DevicePreviewFiles: previewFiles.DevicePreviewFiles,
    UserPreviewFiles: userPreviewFiles.UserPreviewFiles,
    devicePreviewJobId: previewFiles.devicePreviewJobId,
    JobStart: start.JobStart,
    createJobFileStore: files.createJobFileStore,
    COMMAND_PREVIEW_FAMILY: actions.COMMAND_PREVIEW_FAMILY,
    STATUS_PREVIEW_FAMILY: actions.STATUS_PREVIEW_FAMILY,
    actionManifestDigest: actions.actionManifestDigest,
    DEVICE_ACTION_ROUTE_ACTIONS: guards.DEVICE_ACTION_ROUTE_ACTIONS,
    requireDeviceActions: guards.requireDeviceActions,
    requireDeviceAction: guards.requireDeviceAction,
    selectionStorageKey: selection.selectionStorageKey,
    deviceDescriptor: query.deviceDescriptor,
    DeviceCommandsController: controller.DeviceCommandsController,
    DeviceStatusChangesController: controller.DeviceStatusChangesController,
    ApplicationExceptionFilter: security.ApplicationExceptionFilter,
    DevicesService: devices.DevicesService,
    AuthService: auth.AuthService,
    DatabaseService: database.DatabaseService,
  };
};

/** The action previews and their route and SQL permissions of card B3 (design sections 2, 6, 7). */
export async function qualifyDeviceActions({ runtime, migrator, issuer }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const {
    DeviceActions,
    DeviceWriteConfirm,
    DevicePreviewFiles,
    UserPreviewFiles,
    devicePreviewJobId,
    JobStart,
    createJobFileStore,
    COMMAND_PREVIEW_FAMILY,
    STATUS_PREVIEW_FAMILY,
    DEVICE_ACTION_ROUTE_ACTIONS,
    requireDeviceActions,
    requireDeviceAction,
    selectionStorageKey,
    deviceDescriptor,
    DeviceCommandsController,
    DeviceStatusChangesController,
    ApplicationExceptionFilter,
    DevicesService,
    AuthService,
    DatabaseService,
  } = await load();
  const actor = randomUUID();
  const createdPrincipals = [actor];
  const accessIds = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  // The artifacts and devices of the card B3 checks below. Each one leaves in cleanup().
  const artifacts = new Set();
  const key = {
    gridId: 'devices',
    tabId: '66666666-6666-4666-8666-666666666666',
  };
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
  // The service stores the manifest before the confirmation function runs. Publish a real, ready
  // artifact for each stored document, so a confirmation that reaches the function finds one.
  // Card B9c stages the job files on the confirmation transaction, in a real artifact store.
  const artifactDirectory = await mkdtemp(join(tmpdir(), 'cc-b3a-artifacts-'));
  await chmod(artifactDirectory, 0o700);
  const previews = new DevicePreviewFiles(
    new UserPreviewFiles(artifactDirectory),
  );
  const previewFiles = async () =>
    (await readdir(artifactDirectory, { recursive: true })).map(String).sort();
  const previewFolders = async () =>
    (await readdir(join(artifactDirectory, 'previews')).catch(() => [])).sort();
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
  const stagings = [];
  const database = {
    connection: { query: (text, values) => runtime.query(text, values) },
    async transaction(run) {
      await runtime.query('BEGIN');
      try {
        const result = await run(runtime);
        await runtime.query('COMMIT');
        return result;
      } catch (error) {
        await runtime.query('ROLLBACK');
        throw error;
      }
    },
  };
  // Card 6b: the command confirmation now creates a new-model job and launches the poll flow, so
  // the suite supplies the real `JobStart` over a recording orchestrator double.
  const executionStarts = [];
  const jobStart = new JobStart({
    database,
    orchestration: {
      startJobExecution: async (input) => {
        executionStarts.push(input);
        return `kestra-${randomUUID()}`;
      },
    },
    location: artifactDirectory,
    installerBatchConcurrency: null,
    workflows: new Map([
      ['deviceCommand', 'job_execution_poll'],
      ['deviceStatus', 'job_execution'],
      ['deviceUpdate', 'job_execution'],
      ['deviceSync', 'job_execution'],
    ]),
    store: async (location) => createJobFileStore({ location }),
  });
  const confirmations = new DeviceWriteConfirm(database, jobStart, previews);
  const actions = new DeviceActions(database, cache, confirmations, {
    previews,
    jobStart,
  });
  const current = { customerId: customer, generation };
  const grants = (
    names = [
      'devices:read',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
    ],
  ) =>
    names.map((action) => ({
      action,
      scope: { kind: 'district', customerId: customer },
    }));
  const coverageOf = (
    names = session.identity.grants.map((grant) => grant.action),
  ) => names.map((action) => ({ action, coverage: 'all' }));
  const session = {
    identity: {
      id: actor,
      displayName: 'B3 action actor',
      permissions: [],
      permissionVersion: 1,
      grants: grants(),
      preferences: {},
      assetCoverage: coverageOf([
        'devices:read',
        'devices:bulk-actions',
        'devices:commands',
        'devices:status',
      ]),
      scopeRevision: 1,
    },
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    csrfToken: 'a'.repeat(64),
  };
  const sessionFor = (id, names) => ({
    ...session,
    identity: {
      ...session.identity,
      id,
      grants: grants(names),
      assetCoverage: coverageOf(names),
    },
  });
  const addScopedPrincipal = async (label, names) => {
    const id = await createPrincipal(label, names);
    accessIds.principals.push(id);
    return id;
  };
  const addRole = async (name, actions) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
      [id, name],
    );
    accessIds.roles.push(id);
    for (const action of actions)
      await migrator.query(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const addCollection = async (name, entries) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    accessIds.collections.push(id);
    for (const [unit, includeDescendants] of entries)
      await migrator.query(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, unit, includeDescendants, customer],
      );
    return id;
  };
  const addAssignment = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    accessIds.assignments.push(id);
    return id;
  };
  const liveCoverage = async (principalId) =>
    (
      await migrator.query(
        `SELECT a.action,cc.asset_coverage(p.id,p.permission_version,a.action) AS coverage
           FROM cc.application_principals p JOIN cc.asset_actions a ON true
           WHERE p.id=$1 ORDER BY a.action`,
        [principalId],
      )
    ).rows
      .filter((row) => row.coverage === 'all' || row.coverage === 'scoped')
      .map((row) => ({ action: row.action, coverage: row.coverage }));
  const liveSession = async (id, displayName) => {
    const principal = (
      await migrator.query(
        'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
        [id],
      )
    ).rows[0];
    return {
      ...session,
      identity: {
        ...session.identity,
        id,
        displayName,
        permissionVersion: principal.permission_version,
        grants: [],
        assetCoverage: await liveCoverage(id),
        scopeRevision: principal.scope_revision,
      },
    };
  };
  const insertScopedDevice = async (
    id,
    { path, tag, serial, status = 'ACTIVE' },
  ) =>
    migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
         status,status_observed_at,last_entity_sync,removed_at)
       VALUES($1,$2,$3,'S2B4 action model',$4,$5,$6,clock_timestamp(),clock_timestamp(),NULL)
       ON CONFLICT(customer_id,device_id) DO UPDATE SET serial_number=EXCLUDED.serial_number,
         asset_tag=EXCLUDED.asset_tag,org_unit_path=EXCLUDED.org_unit_path,status=EXCLUDED.status,
         status_observed_at=EXCLUDED.status_observed_at,last_entity_sync=clock_timestamp()`,
      [customer, id, serial ?? `SN-${id}`, tag ?? `AT-${id}`, path, status],
    );
  let doubleDisplay = 0;
  const previewDouble = () => ({
    connection: {
      query: async (text, values) => {
        if (text.includes('cc.open_device_preview'))
          return {
            rows: [
              {
                result: {
                  outcome: 'opened',
                  displayId: `PV-${String(++doubleDisplay).padStart(3, '0')}`,
                  preparedAt: new Date().toISOString(),
                  expiresAt: new Date(
                    Date.now() + 14 * 60 * 1000,
                  ).toISOString(),
                },
              },
            ],
          };
        return runtime.query(text, values);
      },
    },
    transaction: async (run) =>
      run({ query: (text, values) => runtime.query(text, values) }),
  });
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
  const raw = (additions) =>
    JSON.stringify({
      terms: [],
      groups: [],
      additions,
      exceptions: [],
      changedAt: new Date().toISOString(),
    });
  const fresh = (additions) => selections.set(selectionKey, raw(additions));
  /** The stored selection of one person. Each principal reads its own cache key. */
  const freshFor = (id, additions) =>
    selections.set(
      selectionStorageKey(deviceDescriptor, id, key),
      raw(additions),
    );
  const insertDevice = async (id, status, extra = {}) =>
    migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
         status,status_observed_at,last_entity_sync,removed_at)
       VALUES($1,$2,$3,'B3A model',$4,'/B3A School',$5,$6,clock_timestamp(),$7)
       ON CONFLICT(customer_id,device_id) DO UPDATE SET status=EXCLUDED.status,
         status_observed_at=EXCLUDED.status_observed_at,
         last_entity_sync=clock_timestamp(),removed_at=EXCLUDED.removed_at`,
      [
        customer,
        id,
        `SN-${id}`,
        `AT-${id}`,
        status,
        extra.observedAt ?? new Date(),
        extra.removed ?? null,
      ],
    );
  const createPrincipal = async (label, names) => {
    const id = randomUUID();
    createdPrincipals.push(id);
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `b3a-${label}-${id}`, `B3A ${label}`],
    );
    for (const action of names)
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
    await clearJobs(migrator, 'requested_by=$1', [id]);
    await migrator.query(
      'DELETE FROM cc.application_grants WHERE principal_id=$1',
      [id],
    );
    // Audit card 3: a principal named by a security event stays (eng-lead ruling P4).
    await migrator.query(
      `DELETE FROM cc.application_principals p
        WHERE p.id=$1 AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [id],
    );
  };
  const cleanup = async () => {
    await migrator
      .query(
        "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 's2b4-%'",
        [customer],
      )
      .catch(() => undefined);
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    await migrator
      .query(
        "DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id LIKE 's2b4-%'",
        [customer],
      )
      .catch(() => undefined);
    for (const id of createdPrincipals.slice(1)) await removePrincipal(id);
    await removePrincipal(actor);
    for (const id of artifacts)
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND (device_id LIKE 'b3a-%' OR device_id LIKE 'b6-%')",
      [customer],
    );
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 's2b4-%'",
      [customer],
    );
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    await migrator.query(
      "DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id LIKE 's2b4-%'",
      [customer],
    );
  };
  const directOpen = (principal, action, expiresMinutes = 15) =>
    runtime
      .query(
        'SELECT cc.open_device_preview($1::uuid,$2::integer,$3::text,$4::text,$5::integer) AS result',
        [principal, 1, customer, action, expiresMinutes],
      )
      .then((answer) => answer.rows[0].result);
  const routeRequest = (id, names, correlationId = randomUUID()) => ({
    session: sessionFor(id, names),
    correlationId,
  });
  const controllerFor = (family, jobs = {}) => {
    const appDatabase = new DatabaseService({ deployment: undefined });
    appDatabase.pool = {
      query: (text, values) => runtime.query(text, values),
    };
    const auth = new AuthService(
      { deployment: { phase: 3 } },
      appDatabase,
      {},
      {},
      {},
    );
    const devices = new DevicesService(database, {}, {});
    return family === 'commands'
      ? new DeviceCommandsController(devices, actions, auth, jobs)
      : new DeviceStatusChangesController(devices, actions, auth, jobs);
  };

  try {
    await migrator.query('UPDATE cc.google_connection SET active=true');
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [actor, issuer, `b3a-${actor}`, 'B3A action actor'],
    );
    for (const grant of grants())
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [actor, grant.action, JSON.stringify(grant.scope)],
      );
    await insertDevice('b3a-active', 'ACTIVE');
    await insertDevice('b3a-disabled', 'DISABLED');
    await insertDevice('b3a-deprovisioned', 'DEPROVISIONED');
    await insertDevice('b3a-active-2', 'ACTIVE');
    await insertDevice('b3a-active-3', 'ACTIVE');
    await insertDevice('b3a-removed', 'ACTIVE', { removed: new Date() });
    // The devices of the card B3 checks below.
    for (const deviceId of [
      'b3a-powerwash',
      'b3a-deprovision',
      'b3a-wipe',
      'b3a-reboot',
      'b3a-powerwash-early',
      'b3a-powerwash-late',
      // The card B6 checks below.
      'b6-active',
      'b6-deprovision-target',
      'b6-powerwash',
    ])
      await insertDevice(deviceId, 'ACTIVE');
    await insertDevice('b6-disabled', 'DISABLED');
    await insertDevice('b6-deprovisioned', 'DEPROVISIONED');

    let rebootPreview;
    await check(
      'B3A a Reboot preview lists each excluded status with its reason',
      async () => {
        fresh(['b3a-active', 'b3a-disabled', 'b3a-deprovisioned']);
        rebootPreview = await actions.preview(session, current, 'reboot', key);
        assert.match(rebootPreview.displayId, /^PV-\d{3,}$/);
        assert.equal(rebootPreview.action, 'reboot');
        assert.equal(rebootPreview.commandType, 'REBOOT');
        assert.equal(rebootPreview.statusAction, null);
        assert.equal(rebootPreview.selected, 3);
        assert.equal(rebootPreview.eligible, 1);
        assert.equal(rebootPreview.excluded, 2);
        const page = await actions.targets(
          session,
          rebootPreview.previewId,
          COMMAND_PREVIEW_FAMILY,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((row) => [
            row.deviceId,
            row.disposition,
            row.exclusionReason,
          ]),
          [
            // The selection resolves in device_id order.
            ['b3a-active', 'eligible', null],
            ['b3a-deprovisioned', 'excluded', 'device-deprovisioned'],
            ['b3a-disabled', 'excluded', 'device-disabled'],
          ],
        );
        assert.deepEqual(
          page.targets.map((row) => row.observedStatus),
          ['ACTIVE', 'DEPROVISIONED', 'DISABLED'],
        );
        const stored = await previews.summary(rebootPreview.previewId);
        assert.deepEqual(
          stored && {
            action: stored.action,
            actionVersion: stored.actionVersion,
            fieldChanges: stored.fieldChanges,
            manifestDigest: stored.manifestDigest,
            selected: stored.selected,
            eligible: stored.eligible,
            unchanged: stored.unchanged,
            excluded: stored.excluded,
          },
          {
            action: 'reboot',
            actionVersion: 1,
            fieldChanges: 0,
            manifestDigest: rebootPreview.manifestDigest,
            selected: 3,
            eligible: 1,
            unchanged: 0,
            excluded: 2,
          },
        );
        const expected = createHash('sha256')
          .update(
            JSON.stringify({
              action: 'reboot',
              actionVersion: 1,
              googleAction: 'REBOOT',
              targets: [['b3a-active', 'ACTIVE']],
            }),
          )
          .digest('hex');
        assert.equal(stored.manifestDigest, expected);
        const targetRows = await targetFile(rebootPreview.previewId);
        assert.deepEqual(
          targetRows.map((row) => [
            row.deviceId,
            row.observedStatus,
            row.disposition,
            row.exclusionReason,
          ]),
          [
            ['b3a-active', 'ACTIVE', 'eligible', null],
            [
              'b3a-deprovisioned',
              'DEPROVISIONED',
              'excluded',
              'device-deprovisioned',
            ],
            ['b3a-disabled', 'DISABLED', 'excluded', 'device-disabled'],
          ],
        );
        assert.ok(
          targetRows.every((row) => typeof row.observedAt === 'string'),
          'Each target stores the cached status stamp.',
        );
      },
    );

    await check(
      'B3A a Re-enable preview of ACTIVE devices shows zero eligible and confirm answers 422',
      async () => {
        fresh(['b3a-active-2', 'b3a-active-3']);
        const preview = await actions.preview(
          session,
          current,
          'reenable',
          key,
        );
        assert.equal(preview.action, 'reenable');
        assert.equal(preview.statusAction, 'reenable');
        assert.equal(preview.commandType, null);
        assert.equal(preview.selected, 2);
        assert.equal(preview.eligible, 0);
        assert.equal(preview.excluded, 2);
        const page = await actions.targets(
          session,
          preview.previewId,
          STATUS_PREVIEW_FAMILY,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((row) => [row.deviceId, row.exclusionReason]),
          [
            ['b3a-active-2', 'device-active'],
            ['b3a-active-3', 'device-active'],
          ],
        );
        await assert.rejects(
          actions.confirm(
            session,
            current,
            preview.previewId,
            {
              manifestDigest: preview.manifestDigest,
              acknowledged: true,
            },
            STATUS_PREVIEW_FAMILY,
          ),
          (error) => {
            assert.equal(error.getStatus(), 422, String(error));
            assert.deepEqual(error.getResponse(), {
              reason: 'nothing-to-update',
            });
            return true;
          },
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(preview.previewId)],
            )
          ).rows[0].count,
          0,
          'No job row exists for the refused confirmation.',
        );
        assert.equal(
          (
            await migrator.query(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
              [actor],
            )
          ).rows[0].count,
          0,
          'No job row exists for the refused confirmation.',
        );
      },
    );

    await check(
      'B3A a Disable preview accepts an ACTIVE device and refuses a DISABLED one',
      async () => {
        fresh(['b3a-active', 'b3a-disabled']);
        const preview = await actions.preview(session, current, 'disable', key);
        assert.equal(preview.action, 'disable');
        assert.equal(preview.eligible, 1);
        assert.equal(preview.excluded, 1);
        const page = await actions.targets(
          session,
          preview.previewId,
          STATUS_PREVIEW_FAMILY,
          'excluded',
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((row) => [row.deviceId, row.exclusionReason]),
          [['b3a-disabled', 'device-disabled']],
        );
      },
    );

    let limited;
    await check(
      'B3A a person without devices:commands gets 403 from the route and from SQL',
      async () => {
        limited = await createPrincipal('no-command', [
          'devices:read',
          'devices:bulk-actions',
          'devices:status',
        ]);
        const correlationId = randomUUID();
        const request = routeRequest(
          limited,
          ['devices:read', 'devices:bulk-actions', 'devices:status'],
          correlationId,
        );
        await assert.rejects(
          controllerFor('commands').preview(request, {
            ...key,
            commandType: 'REBOOT',
          }),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const events = (
          await migrator.query(
            `SELECT actor_id,detail FROM cc.security_events
             WHERE event='access-denied' AND correlation_id=$1`,
            [correlationId],
          )
        ).rows;
        assert.deepEqual(events, [
          { actor_id: limited, detail: 'devices:commands' },
        ]);
        assert.deepEqual(await directOpen(limited, 'reboot'), {
          outcome: 'forbidden',
        });
      },
    );

    await check(
      'B3A a person without devices:status gets 403 from the status route and from SQL',
      async () => {
        const operator = await createPrincipal('no-status', [
          'devices:read',
          'devices:bulk-actions',
          'devices:commands',
        ]);
        const correlationId = randomUUID();
        await assert.rejects(
          controllerFor('status').preview(
            routeRequest(
              operator,
              ['devices:read', 'devices:bulk-actions', 'devices:commands'],
              correlationId,
            ),
            { ...key, statusAction: 'disable' },
          ),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const events = (
          await migrator.query(
            `SELECT actor_id,detail FROM cc.security_events
             WHERE event='access-denied' AND correlation_id=$1`,
            [correlationId],
          )
        ).rows;
        assert.deepEqual(events, [
          { actor_id: operator, detail: 'devices:status' },
        ]);
        assert.deepEqual(await directOpen(operator, 'reenable'), {
          outcome: 'forbidden',
        });
      },
    );

    await check(
      'B3A a person without devices:bulk-actions gets 403 from each family and from SQL',
      async () => {
        const limitedBulk = await createPrincipal('no-bulk', [
          'devices:read',
          'devices:commands',
          'devices:status',
        ]);
        const names = ['devices:read', 'devices:commands', 'devices:status'];
        const commandCorrelation = randomUUID();
        await assert.rejects(
          controllerFor('commands').preview(
            routeRequest(limitedBulk, names, commandCorrelation),
            { ...key, commandType: 'REBOOT' },
          ),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const statusCorrelation = randomUUID();
        await assert.rejects(
          controllerFor('status').preview(
            routeRequest(limitedBulk, names, statusCorrelation),
            { ...key, statusAction: 'reenable' },
          ),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const events = (
          await migrator.query(
            `SELECT correlation_id,detail FROM cc.security_events
               WHERE event='access-denied' AND correlation_id=ANY($1::uuid[])
               ORDER BY correlation_id`,
            [[commandCorrelation, statusCorrelation].sort()],
          )
        ).rows;
        assert.deepEqual(
          events.map((row) => row.detail),
          ['devices:bulk-actions', 'devices:bulk-actions'],
        );
        for (const action of ['reboot', 'disable'])
          assert.deepEqual(
            await directOpen(limitedBulk, action),
            { outcome: 'forbidden' },
            `SQL refuses ${action} without Bulk Actions.`,
          );
      },
    );

    await check(
      'B3A the route guard requires the read and Bulk Actions pair before the action permission',
      async () => {
        const calls = [];
        const auth = {
          authorize: async (_session, action) => calls.push(action),
          authorizeCoverage: async (_session, action) => calls.push(action),
        };
        await requireDeviceActions(
          auth,
          session,
          customer,
          randomUUID(),
          DEVICE_ACTION_ROUTE_ACTIONS,
        );
        assert.deepEqual(calls, ['devices:read', 'devices:bulk-actions']);
        calls.length = 0;
        for (const action of [
          'reboot',
          'wipe-users',
          'powerwash',
          'disable',
          'reenable',
          'deprovision',
        ])
          await requireDeviceAction(auth, session, randomUUID(), action);
        assert.deepEqual(calls, [
          'devices:commands',
          'devices:wipe',
          'devices:wipe',
          'devices:status',
          'devices:status',
          'devices:deprovision',
        ]);
      },
    );

    // -------------------------------------------------------------------------------------------
    // Card B3: the three actions, the reason, and the typed phrase (design section 5). The routes and
    // the API contracts of these actions arrive in card B6, so each check calls the schema functions
    // directly and reads the rows they write.
    // -------------------------------------------------------------------------------------------
    const wipeActor = await createPrincipal('wipe', [
      'devices:read',
      'devices:bulk-actions',
      'devices:wipe',
      'devices:deprovision',
    ]);
    const adminRow = (text, values = []) =>
      migrator.query(text, values).then((answer) => answer.rows[0]);
    const RETIRING = 'DEPROVISION_REASON_RETIRING_DEVICE';
    const SAME_MODEL = 'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT';
    const wipePreviewNames = [
      'devices:read',
      'devices:bulk-actions',
      'devices:wipe',
      'devices:deprovision',
    ];
    const rejectBody = (family, body, message) =>
      assert.rejects(
        controllerFor(family).preview(
          routeRequest(wipeActor, wipePreviewNames),
          { ...key, ...body },
        ),
        (error) => {
          assert.equal(error.name, 'ZodError', `${message}: ${error.message}`);
          return true;
        },
      );
    await check(
      "B3 a Deprovision preview needs one of Google's four reasons, and no other action carries one",
      async () => {
        await rejectBody(
          'status',
          { statusAction: 'deprovision' },
          'A Deprovision preview without a reason',
        );
        await rejectBody(
          'status',
          {
            statusAction: 'deprovision',
            deprovisionReason: 'DEPROVISION_REASON_OTHER',
          },
          'A fifth reason value',
        );
        await rejectBody(
          'commands',
          {
            commandType: 'REMOTE_POWERWASH',
            deprovisionReason: RETIRING,
          },
          'A Powerwash preview with a reason',
        );
        await rejectBody(
          'status',
          { statusAction: 'disable', deprovisionReason: RETIRING },
          'A Disable preview with a reason',
        );
        await rejectBody(
          'status',
          { statusAction: 'reenable', deprovisionReason: RETIRING },
          'A Re-enable preview with a reason',
        );
        freshFor(wipeActor, ['b6-active']);
        const stored = await controllerFor('status').preview(
          routeRequest(wipeActor, wipePreviewNames),
          {
            ...key,
            statusAction: 'deprovision',
            deprovisionReason: RETIRING,
          },
        );
        assert.equal(stored.action, 'deprovision');
        assert.equal(stored.deprovisionReason, RETIRING);
        freshFor(wipeActor, ['b6-active']);
        const command = await controllerFor('commands').preview(
          routeRequest(wipeActor, wipePreviewNames),
          { ...key, commandType: 'REMOTE_POWERWASH' },
        );
        assert.equal(command.action, 'powerwash');
        assert.equal(command.deprovisionReason, null);
      },
    );

    await check(
      'B3 a person without devices:wipe receives forbidden for a Powerwash preview',
      async () => {
        const limited = await createPrincipal('no-wipe', [
          'devices:read',
          'devices:bulk-actions',
          'devices:commands',
        ]);
        for (const action of ['powerwash', 'wipe-users'])
          assert.deepEqual(
            await directOpen(limited, action),
            { outcome: 'forbidden' },
            `SQL refuses ${action} without devices:wipe.`,
          );
        const capable = (principal, action) =>
          adminRow('SELECT cc.write_capable($1,$2,$3) AS capable', [
            principal,
            customer,
            action,
          ]).then((row) => row.capable);
        assert.equal(await capable(limited, 'reboot'), true);
        assert.equal(await capable(limited, 'powerwash'), false);
        assert.equal(await capable(limited, 'wipe-users'), false);
        assert.equal(await capable(limited, 'deprovision'), false);
        assert.equal(await capable(wipeActor, 'powerwash'), true);
        assert.equal(await capable(wipeActor, 'wipe-users'), true);
        assert.equal(await capable(wipeActor, 'deprovision'), true);
        assert.equal(await capable(wipeActor, 'reboot'), false);
      },
    );

    await check(
      'B3 the preview manifest carries the Deprovision reason and no command reason',
      async () => {
        freshFor(wipeActor, ['b6-active']);
        const deprovision = await controllerFor('status').preview(
          routeRequest(wipeActor, wipePreviewNames),
          {
            ...key,
            statusAction: 'deprovision',
            deprovisionReason: SAME_MODEL,
          },
        );
        assert.equal(deprovision.action, 'deprovision');
        const manifest = await previews.summary(deprovision.previewId);
        assert.equal(manifest.deprovisionReason, SAME_MODEL);
        freshFor(wipeActor, ['b6-active']);
        const command = await controllerFor('commands').preview(
          routeRequest(wipeActor, wipePreviewNames),
          { ...key, commandType: 'REMOTE_POWERWASH' },
        );
        assert.equal(command.action, 'powerwash');
        const commandManifest = await previews.summary(command.previewId);
        assert.equal(
          commandManifest.deprovisionReason,
          null,
          'A command summary carries no reason.',
        );
      },
    );

    await check(
      'B3 the preview function keeps PUBLIC out and grants the runtime',
      async () => {
        const signature = 'open_device_preview(uuid,integer,text,text,integer)';
        assert.ok(
          (await adminRow(`SELECT to_regprocedure('cc.${signature}') AS found`))
            .found,
          'The preview function carries its signature.',
        );
        const row = await adminRow(
          `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant,
            COALESCE(bool_or(a.grantee=(SELECT oid FROM pg_roles WHERE rolname='cc-app')),false) AS app_grant
           FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
           WHERE p.oid=to_regprocedure('cc.${signature}')`,
        );
        assert.equal(
          row.public_grant,
          false,
          `${signature} grants PUBLIC EXECUTE.`,
        );
        assert.equal(row.app_grant, true, `${signature} runtime grant`);
      },
    );

    // -------------------------------------------------------------------------------------------
    // Card B6: the previews and confirmations of the three actions (design sections 1 to 3).
    // -------------------------------------------------------------------------------------------
    const commandsNames = [
      'devices:read',
      'devices:bulk-actions',
      'devices:commands',
    ];
    const statusNames = [
      'devices:read',
      'devices:bulk-actions',
      'devices:status',
    ];
    const wipeNames = [
      'devices:read',
      'devices:bulk-actions',
      'devices:wipe',
      'devices:deprovision',
    ];
    const wipeSession = sessionFor(wipeActor, wipeNames);
    const commandsOnly = await createPrincipal('b6-commands', commandsNames);
    const statusOnly = await createPrincipal('b6-status', statusNames);

    await check(
      'B6 a person with only devices:commands previews Reboot and receives 403 for Powerwash',
      async () => {
        freshFor(commandsOnly, ['b6-active']);
        const reboot = await controllerFor('commands').preview(
          routeRequest(commandsOnly, commandsNames),
          { ...key, commandType: 'REBOOT' },
        );
        assert.equal(reboot.action, 'reboot');
        assert.equal(reboot.commandType, 'REBOOT');
        assert.equal(reboot.deprovisionReason, null);
        assert.equal(reboot.selected, 1);
        assert.equal(reboot.eligible, 1);
        const correlationId = randomUUID();
        await assert.rejects(
          controllerFor('commands').preview(
            routeRequest(commandsOnly, commandsNames, correlationId),
            { ...key, commandType: 'REMOTE_POWERWASH' },
          ),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const events = (
          await migrator.query(
            `SELECT detail FROM cc.security_events
               WHERE event='access-denied' AND correlation_id=$1`,
            [correlationId],
          )
        ).rows;
        assert.deepEqual(
          events.map((row) => row.detail),
          ['devices:wipe'],
          'The route checks the Powerwash permission after the family guard.',
        );
        assert.deepEqual(
          await directOpen(commandsOnly, 'powerwash'),
          { outcome: 'forbidden' },
          'SQL refuses the Powerwash preview without devices:wipe.',
        );
      },
    );

    await check(
      'B6 a person with only devices:status receives 403 for a Deprovision preview',
      async () => {
        const correlationId = randomUUID();
        await assert.rejects(
          controllerFor('status').preview(
            routeRequest(statusOnly, statusNames, correlationId),
            {
              ...key,
              statusAction: 'deprovision',
              deprovisionReason: RETIRING,
            },
          ),
          (error) => {
            assert.equal(error.getStatus?.(), 403, String(error));
            return true;
          },
        );
        const events = (
          await migrator.query(
            `SELECT detail FROM cc.security_events
               WHERE event='access-denied' AND correlation_id=$1`,
            [correlationId],
          )
        ).rows;
        assert.deepEqual(
          events.map((row) => row.detail),
          ['devices:deprovision'],
        );
        assert.deepEqual(
          await directOpen(statusOnly, 'deprovision'),
          { outcome: 'forbidden' },
          'SQL refuses the Deprovision preview without devices:deprovision.',
        );
      },
    );

    await check(
      'B6 a Deprovision preview without a reason answers 400 before any person check',
      async () => {
        const correlationId = randomUUID();
        const rejection = await controllerFor('status')
          .preview(routeRequest(statusOnly, statusNames, correlationId), {
            ...key,
            statusAction: 'deprovision',
          })
          .then(
            () => null,
            (error) => error,
          );
        assert.ok(
          rejection,
          'The route refuses a Deprovision body without a reason.',
        );
        assert.equal(rejection.name, 'ZodError');
        // The Zod handler answers the generic 400 body of the exception filter.
        const response = {
          code: 0,
          body: null,
          status(code) {
            this.code = code;
            return this;
          },
          json(body) {
            this.body = body;
            return this;
          },
        };
        const host = {
          switchToHttp: () => ({
            getRequest: () => ({
              path: '/api/devices/status-changes/previews',
              correlationId,
            }),
            getResponse: () => response,
          }),
        };
        new ApplicationExceptionFilter().catch(rejection, host);
        assert.equal(response.code, 400);
        assert.equal(response.body.code, 'invalid-request');
      },
    );

    await check(
      'B6 a Powerwash preview of ACTIVE, DISABLED, and DEPROVISIONED devices lists two exclusion reasons',
      async () => {
        freshFor(wipeActor, ['b6-active', 'b6-disabled', 'b6-deprovisioned']);
        const preview = await actions.preview(
          wipeSession,
          current,
          'powerwash',
          key,
        );
        assert.equal(preview.action, 'powerwash');
        assert.equal(preview.commandType, 'REMOTE_POWERWASH');
        assert.equal(preview.statusAction, null);
        assert.equal(preview.deprovisionReason, null);
        assert.equal(preview.selected, 3);
        assert.equal(preview.eligible, 1);
        assert.equal(preview.excluded, 2);
        const page = await actions.targets(
          wipeSession,
          preview.previewId,
          COMMAND_PREVIEW_FAMILY,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((row) => [
            row.deviceId,
            row.disposition,
            row.exclusionReason,
          ]),
          [
            ['b6-active', 'eligible', null],
            ['b6-deprovisioned', 'excluded', 'device-deprovisioned'],
            ['b6-disabled', 'excluded', 'device-disabled'],
          ],
        );
      },
    );

    await check(
      'B6 a Powerwash preview answers phrase-mismatch for WIPE and stores no manifest',
      async () => {
        freshFor(wipeActor, ['b6-powerwash']);
        const preview = await actions.preview(
          wipeSession,
          current,
          'powerwash',
          key,
        );
        assert.equal(preview.action, 'powerwash');
        const storedBefore = stagings.length;
        const filesBefore = await previewFiles();
        const jobsBefore = (
          await adminRow(
            'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
            [wipeActor],
          )
        ).count;
        await assert.rejects(
          actions.confirm(
            wipeSession,
            current,
            preview.previewId,
            {
              manifestDigest: preview.manifestDigest,
              acknowledged: true,
              typedPhrase: 'WIPE',
            },
            COMMAND_PREVIEW_FAMILY,
          ),
          (error) => {
            assert.equal(error.getStatus(), 422, String(error));
            assert.deepEqual(error.getResponse(), {
              reason: 'phrase-mismatch',
            });
            return true;
          },
        );
        assert.equal(
          stagings.length,
          storedBefore,
          'A mismatch stages no job file.',
        );
        assert.deepEqual(
          await previewFiles(),
          filesBefore,
          'A mismatch writes no job file.',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
              [devicePreviewJobId(preview.previewId)],
            )
          ).count,
          0,
          'A mismatch leaves the preview without a job.',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS count FROM cc.jobs WHERE requested_by=$1',
              [wipeActor],
            )
          ).count,
          jobsBefore,
          'A mismatch creates no job.',
        );
        // The right phrase still confirms, after trimming the typed spaces.
        const accepted = await actions.confirm(
          wipeSession,
          current,
          preview.previewId,
          {
            manifestDigest: preview.manifestDigest,
            acknowledged: true,
            typedPhrase: ' POWERWASH ',
          },
          COMMAND_PREVIEW_FAMILY,
        );
        assert.equal(accepted.existing, false);
        assert.match(accepted.receipt.displayId, /^CMD-\d{3,}$/);
        // Card 6b: the confirmation writes one new-model command job, and the launch starts the
        // poll workflow after the commit. No old dispatcher batch row exists.
        const pipeline = await adminRow(
          `SELECT j.status,j.kind,j.target_count,j.batch_count,j.type,j.workflow
          FROM cc.jobs j WHERE j.job_id=$1`,
          [accepted.receipt.jobId],
        );
        assert.deepEqual(pipeline, {
          status: 'accepted',
          kind: 'device-command',
          target_count: 1,
          batch_count: null,
          type: 'deviceCommand',
          workflow: 'job_execution_poll',
        });
        assert.equal(executionStarts.length, 1);
        assert.equal(executionStarts[0].workflow, 'job_execution_poll');
        // The stateless preview keeps its frozen target file for the confirmation read.
        assert.equal(
          (await targetFile(preview.previewId)).length,
          1,
          'The stateless preview keeps the confirmed target.',
        );
        assert.equal(
          accepted.receipt.jobId,
          devicePreviewJobId(preview.previewId),
          'The derived job ID fences the preview to one command job.',
        );
      },
    );

    // OU access S2-B4: scoped action previews, the M2 count, the write test, and stored scope
    // changes for the command and status families.
    await migrator.query(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name)
       VALUES
         ($1,'s2b4-root','/',NULL,'District'),
         ($1,'s2b4-schools','/Schools','s2b4-root','Schools'),
         ($1,'s2b4-smith','/Schools/Smith','s2b4-schools','Smith'),
         ($1,'s2b4-smith-students','/Schools/Smith/Students','s2b4-smith','Smith Students'),
         ($1,'s2b4-smith-staff','/Schools/Smith/Staff','s2b4-smith','Smith Staff'),
         ($1,'s2b4-jones','/Schools/Jones','s2b4-schools','Jones'),
         ($1,'s2b4-jones-students','/Schools/Jones/Students','s2b4-jones','Jones Students')
       ON CONFLICT(customer_id,org_unit_id) DO UPDATE SET
         org_unit_path=EXCLUDED.org_unit_path,parent_org_unit_id=EXCLUDED.parent_org_unit_id,
         name=EXCLUDED.name`,
      [customer],
    );
    await insertScopedDevice('s2b4-action-smith', {
      path: '/Schools/Smith/Students',
      tag: 'S2B4-ACT-IN',
      serial: 'SN-s2b4-action-smith',
    });
    await insertScopedDevice('s2b4-action-jones', {
      path: '/Schools/Jones/Students',
      tag: 'S2B4-ACT-JONES',
      serial: 'SN-s2b4-action-jones-secret',
    });
    // The writerSmith person has district action grants and a Smith Device Read assignment.
    const writerSmith = await addScopedPrincipal('writer-smith', [
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
    ]);
    const readRole = await addRole('S2B4 Read Role', ['devices:read']);
    const smithCollection = await addCollection('S2B4 Smith', [
      ['s2b4-smith', true],
    ]);
    await addAssignment(writerSmith, readRole, smithCollection);
    await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
      [writerSmith],
    ]);
    const writerSmithSession = await liveSession(
      writerSmith,
      'Action Writer Smith',
    );
    assert.equal(
      writerSmithSession.identity.assetCoverage.find(
        (one) => one.action === 'devices:read',
      )?.coverage,
      'scoped',
    );

    await check(
      'S2B4 action M2 counts outside IDs for a command and a status change without a leak',
      async () => {
        for (const action of ['reboot', 'disable']) {
          const family =
            action === 'reboot'
              ? COMMAND_PREVIEW_FAMILY
              : STATUS_PREVIEW_FAMILY;
          freshFor(writerSmith, ['s2b4-action-smith', 's2b4-action-jones']);
          const outside = await actions.preview(
            writerSmithSession,
            current,
            action,
            key,
          );
          assert.equal(outside.selected, 2);
          assert.equal(outside.eligible, 1);
          assert.equal(outside.excluded, 1);
          const stored = await previews.summary(outside.previewId);
          assert.equal(stored?.selected, 2);
          assert.equal(stored?.excluded, 1);
          const page = await actions.targets(
            writerSmithSession,
            outside.previewId,
            family,
            undefined,
            undefined,
            100,
          );
          const text =
            JSON.stringify(outside) +
            JSON.stringify(stored) +
            JSON.stringify(page) +
            JSON.stringify(await targetFile(outside.previewId));
          for (const forbidden of [
            's2b4-action-jones',
            'SN-s2b4-action-jones-secret',
            '/Schools/Jones',
            's2b4-action-deleted',
          ])
            assert.equal(
              text.includes(forbidden),
              false,
              `${action}: ${forbidden}`,
            );
          freshFor(writerSmith, ['s2b4-action-smith', 's2b4-action-deleted']);
          const deleted = await actions.preview(
            writerSmithSession,
            current,
            action,
            key,
          );
          assert.equal(deleted.selected, 2);
          assert.equal(deleted.eligible, 1);
          assert.equal(deleted.excluded, 1);
          assert.deepEqual(
            [
              outside.selected,
              outside.eligible,
              outside.excluded,
              outside.conflicts,
            ],
            [
              deleted.selected,
              deleted.eligible,
              deleted.excluded,
              deleted.conflicts,
            ],
          );
          assert.equal(
            JSON.stringify(deleted).includes('s2b4-action-deleted'),
            false,
          );
        }
      },
    );

    await check(
      'S2B4 stored action preview reads answer 409 scope-changed for command and status',
      async () => {
        for (const action of ['reboot', 'disable']) {
          const family =
            action === 'reboot'
              ? COMMAND_PREVIEW_FAMILY
              : STATUS_PREVIEW_FAMILY;
          freshFor(writerSmith, ['s2b4-action-smith']);
          const preview = await actions.preview(
            writerSmithSession,
            current,
            action,
            key,
          );
          const bumped = (
            await migrator.query(
              'UPDATE cc.application_principals SET scope_revision=scope_revision+1 WHERE id=$1 RETURNING scope_revision',
              [writerSmith],
            )
          ).rows[0].scope_revision;
          try {
            const moved = {
              ...writerSmithSession,
              identity: {
                ...writerSmithSession.identity,
                scopeRevision: bumped,
              },
            };
            const authorize = async () => undefined;
            for (const call of [
              () =>
                actions.previewById(
                  moved,
                  preview.previewId,
                  family,
                  authorize,
                ),
              () =>
                actions.targets(
                  moved,
                  preview.previewId,
                  family,
                  undefined,
                  undefined,
                  100,
                  authorize,
                ),
            ]) {
              await assert.rejects(call(), (error) => {
                assert.equal(error.getStatus(), 409);
                assert.deepEqual(error.getResponse(), {
                  reason: 'scope-changed',
                });
                assert.equal(
                  JSON.stringify(error.getResponse()).includes(
                    's2b4-action-smith',
                  ),
                  false,
                );
                return true;
              });
            }
          } finally {
            await migrator.query(
              'UPDATE cc.application_principals SET scope_revision=$2 WHERE id=$1',
              [writerSmith, writerSmithSession.identity.scopeRevision],
            );
          }
        }
      },
    );

    // The split scoped writer has no grant. Bulk sits on Smith; commands and status sit on Jones.
    const splitWriter = await addScopedPrincipal('split-writer', []);
    const readBulkRole = await addRole('S2B4 Read Bulk', [
      'devices:read',
      'devices:bulk-actions',
    ]);
    const commandRole = await addRole('S2B4 Command Role', [
      'devices:commands',
    ]);
    const statusRole = await addRole('S2B4 Status Role', ['devices:status']);
    const jonesCollection = await addCollection('S2B4 Jones', [
      ['s2b4-jones', true],
    ]);
    await addAssignment(splitWriter, readBulkRole, smithCollection);
    await addAssignment(splitWriter, commandRole, jonesCollection);
    await addAssignment(splitWriter, statusRole, jonesCollection);
    await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
      [splitWriter],
    ]);
    const splitSession = await liveSession(splitWriter, 'Action Split Writer');
    const doubledActions = new DeviceActions(
      previewDouble(),
      cache,
      confirmations,
      { previews, jobStart },
    );

    await check(
      'S2B4 action write test needs bulk and the action scope for each row',
      async () => {
        for (const action of ['reboot', 'disable']) {
          const family =
            action === 'reboot'
              ? COMMAND_PREVIEW_FAMILY
              : STATUS_PREVIEW_FAMILY;
          freshFor(splitWriter, ['s2b4-action-smith', 's2b4-action-jones']);
          const preview = await doubledActions.preview(
            splitSession,
            current,
            action,
            key,
          );
          assert.equal(preview.selected, 2);
          assert.equal(preview.eligible, 0);
          assert.equal(preview.excluded, 2);
          const page = await doubledActions.targets(
            splitSession,
            preview.previewId,
            family,
            undefined,
            undefined,
            100,
          );
          assert.deepEqual(
            page.targets.map((target) => [
              target.deviceId,
              target.disposition,
              target.exclusionReason,
            ]),
            [
              ['s2b4-action-jones', 'excluded', 'outside-write-scope'],
              ['s2b4-action-smith', 'excluded', 'outside-write-scope'],
            ],
          );
        }
      },
    );

    await check(
      'S2B5 the open gate admits the split scoped action writer without a double',
      async () => {
        freshFor(splitWriter, ['s2b4-action-smith']);
        const preview = await actions.preview(
          splitSession,
          current,
          'reboot',
          key,
        );
        assert.equal(preview.selected, 1);
        assert.equal(preview.eligible, 0);
        assert.equal(preview.excluded, 1);
        const page = await actions.targets(
          splitSession,
          preview.previewId,
          COMMAND_PREVIEW_FAMILY,
          undefined,
          undefined,
          100,
        );
        assert.deepEqual(
          page.targets.map((target) => [
            target.deviceId,
            target.disposition,
            target.exclusionReason,
          ]),
          [['s2b4-action-smith', 'excluded', 'outside-write-scope']],
        );
        const opened = await directOpen(splitWriter, 'reboot');
        assert.equal(opened.outcome, 'opened');
        assert.match(opened.displayId, /^PV-/);
      },
    );

    // The baseline Building Technician has scoped coverage only and no district or platform
    // grant. The command and status chains run against the real database, with no double.
    const techLee = await addScopedPrincipal('tech-lee', []);
    const techLeeRole = await addRole('S2B5 Building Technician', [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'users:read',
    ]);
    await addAssignment(techLee, techLeeRole, smithCollection);
    await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
      [techLee],
    ]);
    const techLeeSession = await liveSession(techLee, 'Tech Lee');

    await check(
      'S2B5 tech.lee previews and confirms command and status without a double',
      async () => {
        freshFor(techLee, ['s2b4-action-smith', 's2b4-action-jones']);
        for (const [action, family, option] of [
          ['reboot', COMMAND_PREVIEW_FAMILY, 'COMMAND'],
          ['disable', STATUS_PREVIEW_FAMILY, 'STATUS'],
        ]) {
          const preview = await actions.preview(
            techLeeSession,
            current,
            action,
            key,
          );
          assert.equal(preview.selected, 2);
          assert.equal(preview.eligible, 1);
          assert.equal(preview.excluded, 1);
          const page = await actions.targets(
            techLeeSession,
            preview.previewId,
            family,
            undefined,
            undefined,
            100,
          );
          const rows = new Map(
            page.targets.map((target) => [
              target.deviceId,
              [target.disposition, target.exclusionReason],
            ]),
          );
          assert.equal(page.targets.length, 1);
          assert.deepEqual(rows.get('s2b4-action-smith'), ['eligible', null]);
          assert.equal(rows.has('s2b4-action-jones'), false);
          for (const text of [
            JSON.stringify(preview),
            JSON.stringify(page),
            JSON.stringify(await targetFile(preview.previewId)),
          ])
            for (const forbidden of [
              's2b4-action-jones',
              'SN-s2b4-action-jones-secret',
              '/Schools/Jones',
            ])
              assert.equal(text.includes(forbidden), false, forbidden);
          const accepted = await actions.confirm(
            techLeeSession,
            current,
            preview.previewId,
            { manifestDigest: preview.manifestDigest, acknowledged: true },
            family,
          );
          assert.equal(accepted.existing, false);
          assert.match(accepted.receipt.displayId, /^(CMD|STS)-\d{3,}$/);
          const job = (
            await migrator.query(
              'SELECT status,kind,type,requested_by FROM cc.jobs WHERE job_id=$1',
              [accepted.receipt.jobId],
            )
          ).rows[0];
          assert.deepEqual(job, {
            status: 'accepted',
            kind: action === 'reboot' ? 'device-command' : 'device-status',
            type: action === 'reboot' ? 'deviceCommand' : 'deviceStatus',
            requested_by: techLee,
          });
          assert.equal(
            accepted.receipt.displayId.startsWith(
              option === 'COMMAND' ? 'CMD-' : 'STS-',
            ),
            true,
          );
        }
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
    await rm(artifactDirectory, { recursive: true, force: true });
  }
  if (failures.length)
    throw new Error(`Device action checks failed: ${failures.join(' | ')}`);
  return results;
}
