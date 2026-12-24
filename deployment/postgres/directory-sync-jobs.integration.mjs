import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  resultsPath,
} from '@campus/job-files';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { createDirectorySyncJobTypes } from '../../worker/src/directory-sync-job-types.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * Job execution slice 7c1: the `orgUnitSync` job type of migration 048, the multi-action admission
 * column `cc.coverage_any_actions` of `cc.create_job` (eng-lead ruling of 2026-12-15), and
 * `cc.apply_org_unit_sync`.
 *
 * D1  the `orgUnitSync` row carries both admitted actions, and the four admission cases hold
 * D2  an apply publishes the tree, stores the listing read time, records the security event, and
 *     reports a changed path only for a kept unit with another path
 * D3  an older listing changes no unit, no hierarchy row, and no event, and answers applied false
 * D4  the fence refuses a missing job, another customer, and another type before any write
 * D5  a replaced connection refuses the apply and writes nothing
 * D6  an invalid request or tree raises 22023 and writes nothing
 * D7  the runtime role executes the function and PUBLIC and another role hold no grant
 * D8  a changed baseline is refused and a retried job read replays its accepted decision
 * D9  a created job begins for either single-action caller and refuses a lost authority
 *
 * Slice 7c2 adds the `userSchemaSync` type row, its admission, `cc.apply_user_schema_sync`, and
 * the category confirm category-set lock:
 * U1  the type row, the apply function, its definer search path, and the grants
 * U2  only users:read coverage starts the type, including an OU-scoped holder (G12)
 * U3  an apply replaces the whole set and an older state read writes nothing (G2)
 * U4  a CAT write after the listing time keeps its category (G3)
 * U5  the fence refuses a missing job, another customer, and another type (G4)
 * U6  a replaced connection refuses the apply (G5)
 * U7  an invalid request or category set raises 22023
 * U8  the confirm accepts an unchanged set across a whole-set replacement (t_db9e2750)
 * U9  the real frame binds the diff and schema-change publication to the accepted baseline for
 *     both interleavings (review round 1, R1)
 * U10 the real frame replays the accepted decision after a lost SQL answer without replacing a
 *     newer set, and PostgreSQL holds metadata only (review round 1, R2)
 * U11 the fixture restores a populated category snapshot after success and assertion failure
 *     (review round 1, R4)
 */
export async function qualifyDirectorySyncJobs({ runtime, migrator, issuer }) {
  const results = [];
  const failures = [];
  const createdJobs = [];
  const principals = [];
  const roles = [];
  const collections = [];

  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);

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

  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });
  const rejectDetail = (promise, code, detail) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.code, code);
      assert.equal(error.detail, detail);
      return true;
    });

  const connection = await adminRow(
    'SELECT customer_id, generation, active FROM cc.google_connection LIMIT 1',
  );
  const customer = connection.customer_id;
  const wasActive = connection.active;
  await admin('UPDATE cc.google_connection SET active=true WHERE singleton');

  const savedUnits = await admin(
    `SELECT org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at::text AS observed_at,
        removed_at::text AS removed_at
      FROM cc.org_units WHERE customer_id=$1`,
    [customer],
  );
  const savedHierarchy = await adminRow(
    `SELECT customer_id,revision,refreshed_at::text AS refreshed_at,unit_count,failure,
        failed_at::text AS failed_at
      FROM cc.org_unit_hierarchy WHERE customer_id=$1`,
    [customer],
  );
  const savedDeviceSync = await adminRow(
    `SELECT customer_id,generation,observed_at::text AS observed_at,device_count,
        telemetry_failure,telemetry_failure_requested_by,telemetry_version
      FROM cc.device_sync_state WHERE customer_id=$1`,
    [customer],
  );
  const savedUserSync = await adminRow(
    `SELECT customer_id,generation,observed_at::text AS observed_at,user_count
      FROM cc.user_sync_state WHERE customer_id=$1`,
    [customer],
  );
  const readCategorySnapshot = async () => ({
    state:
      (await adminRow(
        'SELECT read_at::text AS read_at FROM cc.user_attribute_category_state WHERE customer_id=$1',
        [customer],
      )) ?? null,
    categories: await admin(
      `SELECT schema_id,schema_name,display_name,etag,fields::text AS fields,
          read_at::text AS read_at,removed_at::text AS removed_at
        FROM cc.user_attribute_categories WHERE customer_id=$1 ORDER BY schema_id`,
      [customer],
    ),
  });
  const savedCategorySnapshot = await readCategorySnapshot();

  async function restoreTree() {
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    for (const row of savedUnits)
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,
          parent_org_unit_id,name,observed_at,removed_at) VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz)`,
        [
          customer,
          row.org_unit_id,
          row.org_unit_path,
          row.parent_org_unit_id,
          row.name,
          row.observed_at,
          row.removed_at,
        ],
      );
    if (savedHierarchy)
      await admin(
        `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,
          failure,failed_at) VALUES($1,$2,$3::timestamptz,$4,$5,$6::timestamptz)`,
        [
          customer,
          savedHierarchy.revision,
          savedHierarchy.refreshed_at,
          savedHierarchy.unit_count,
          savedHierarchy.failure,
          savedHierarchy.failed_at,
        ],
      );
  }

  async function restoreSyncState(table, saved) {
    await admin(`DELETE FROM cc.${table} WHERE customer_id=$1`, [customer]);
    if (saved)
      await admin(
        `INSERT INTO cc.${table}(customer_id,${Object.keys(saved)
          .filter((key) => key !== 'customer_id')
          .join(',')}) VALUES(${Object.keys(saved)
          .map((_, index) => `$${index + 1}`)
          .join(',')})`,
        Object.values(saved),
      );
  }

  async function restoreCategorySnapshot(snapshot) {
    await admin(
      'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1',
      [customer],
    );
    await admin(
      'DELETE FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    );
    if (snapshot.state)
      await admin(
        'INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES($1,$2::timestamptz)',
        [customer, snapshot.state.read_at],
      );
    for (const row of snapshot.categories)
      await admin(
        `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,
          display_name,etag,fields,read_at,removed_at)
          VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::timestamptz,$8::timestamptz)`,
        [
          customer,
          row.schema_id,
          row.schema_name,
          row.display_name,
          row.etag,
          row.fields,
          row.read_at,
          row.removed_at,
        ],
      );
  }

  async function clean() {
    for (const jobId of createdJobs.splice(0)) {
      await clearJobs(admin, 'job_id=$1', [jobId]);
    }
    await restoreTree();
    await restoreCategorySnapshot(savedCategorySnapshot);
    await restoreSyncState('device_sync_state', savedDeviceSync);
    await restoreSyncState('user_sync_state', savedUserSync);
    // Audit card 3: security events are append-only and stay (eng-lead ruling P4).
  }

  async function finish() {
    await clean();
    await clearAccessRows(admin, { principals, roles, collections });
    await admin(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    // Audit card 3: a principal named by a security event stays (eng-lead ruling P4).
    await admin(
      `DELETE FROM cc.application_principals p
        WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [principals.splice(0)],
    );
    await admin(
      'UPDATE cc.google_connection SET generation=$1,active=$2 WHERE singleton',
      [connection.generation, wasActive],
    );
  }

  async function principal(label) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Directory sync ${label}`],
    );
    principals.push(id);
    return id;
  }
  async function grant(principalId, action, scope = { kind: 'platform' }) {
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
  }
  async function scopedReader(path) {
    const id = await principal('scoped');
    const roleId = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      roleId,
      `Directory scope ${roleId.slice(0, 8)}`,
    ]);
    roles.push(roleId);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
      [roleId, 'devices:read'],
    );
    const collectionId = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collectionId, customer, `Directory scope ${collectionId.slice(0, 8)}`],
    );
    collections.push(collectionId);
    const assignmentId = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignmentId, id, roleId, collectionId],
    );
    await admin(
      'INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,$2,$3,$4)',
      [id, 'devices:read', path, assignmentId],
    );
    return id;
  }

  async function start(actor, type = 'orgUnitSync', customerId = customer) {
    const jobId = randomUUID();
    const correlationId = randomUUID();
    const answer = await call(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor,
        1,
        customerId,
        jobId,
        type,
        'job_execution',
        type === 'deviceSync' ? 1 : null,
        null,
        correlationId,
        null,
        null,
      ],
    );
    createdJobs.push(jobId);
    return { jobId, correlationId, answer };
  }

  /** A read time relative to the database clock, past, and increasing with the step. */
  const readAt = async (step) =>
    (
      await adminRow(
        `SELECT (clock_timestamp() - interval '1 minute' + ($1 || ' milliseconds')::interval)::text AS now`,
        [step],
      )
    ).now;

  const apply = async (
    jobId,
    units,
    when,
    customerId = customer,
    baselineFingerprint,
  ) => {
    const fingerprint =
      baselineFingerprint ??
      (
        await adminRow(
          'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
          [customerId],
        )
      ).fingerprint;
    return call(
      'SELECT cc.apply_org_unit_sync($1,$2,$3,$4::timestamptz,$5) AS result',
      [customerId, jobId, JSON.stringify(units), when, fingerprint],
    );
  };

  const unit = (orgUnitId, name, orgUnitPath, parentOrgUnitId) => ({
    orgUnitId,
    name,
    orgUnitPath,
    parentOrgUnitId,
  });
  const suffix = randomUUID().slice(0, 8);
  const rootId = `root-${suffix}`;
  const childId = `child-${suffix}`;
  const addedId = `added-${suffix}`;
  const rootPath = `/Directory-${suffix}`;
  const childPath = `${rootPath}/Child`;
  const renamedPath = `${rootPath}/Renamed`;
  const addedPath = `${rootPath}/Added`;
  const root = unit(rootId, 'Directory', rootPath, null);
  const child = unit(childId, 'Child', childPath, rootId);
  const added = unit(addedId, 'Added', addedPath, rootId);
  const tree = [root, child];

  async function scopedUserReader(path) {
    const id = await principal('scoped-users');
    const roleId = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      roleId,
      `User scope ${roleId.slice(0, 8)}`,
    ]);
    roles.push(roleId);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
      [roleId, 'users:read'],
    );
    const collectionId = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collectionId, customer, `User scope ${collectionId.slice(0, 8)}`],
    );
    collections.push(collectionId);
    const assignmentId = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignmentId, id, roleId, collectionId],
    );
    await admin(
      'INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,$2,$3,$4)',
      [id, 'users:read', path, assignmentId],
    );
    return id;
  }

  const category = (schemaId, schemaName, etag, fieldName) => ({
    schemaId,
    schemaName,
    displayName: `${schemaName} display`,
    etag,
    fields: [
      {
        fieldId: `field-${fieldName}`,
        fieldName,
        displayName: fieldName,
        fieldType: 'STRING',
        multiValued: false,
        indexed: true,
        readAccessType: 'ADMINS_AND_SELF',
        numericIndexingSpec: null,
      },
    ],
  });
  const applySchema = async (
    jobId,
    categories,
    when,
    customerId = customer,
    baselineFingerprint,
  ) => {
    const fingerprint =
      baselineFingerprint ??
      (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customerId],
        )
      ).fingerprint;
    return call(
      'SELECT cc.apply_user_schema_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
      [customerId, jobId, JSON.stringify(categories), when, fingerprint],
    );
  };
  const storeSet = (categories, when) =>
    admin(
      'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
      [customer, JSON.stringify(categories), when],
    ).then(() => undefined);
  const cacheRows = () =>
    admin(
      `SELECT schema_id,schema_name,display_name,etag,fields,read_at
        FROM cc.user_attribute_categories WHERE customer_id=$1 AND removed_at IS NULL ORDER BY schema_id`,
      [customer],
    );
  const cacheState = () =>
    adminRow(
      'SELECT read_at FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    );
  const dbTime = (offset = '') =>
    adminRow(`SELECT (clock_timestamp()${offset})::text AS at`).then(
      (row) => row.at,
    );

  /** A real frame database over the runtime role, with a fixture credential and optional loss. */
  const frameDatabase = ({ loseFirstApply = false } = {}) => {
    let applyCount = 0;
    const query = async (text, values = []) => {
      if (text.includes('cc.job_google_credential('))
        return {
          rows: [
            {
              result: {
                generation: connection.generation,
                credentialId: randomUUID(),
                envelope: { format: 1 },
              },
            },
          ],
        };
      const answer = await runtime.query(text, values);
      if (text.includes('cc.apply_user_schema_sync(')) {
        applyCount += 1;
        if (loseFirstApply && applyCount === 1)
          throw Object.assign(new Error('accepted apply answer lost'), {
            code: 'ECONNRESET',
          });
      }
      return answer;
    };
    return {
      query,
      async transaction(work) {
        await runtime.query('BEGIN');
        try {
          const answer = await work({
            query: (text, values = []) => query(text, values),
          });
          await runtime.query('COMMIT');
          return answer;
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      },
    };
  };

  /** Build the production frame for one started userSchemaSync job and one listing. */
  const userSchemaFrame = async ({
    store,
    job,
    actor,
    listed,
    publications,
    database,
  }) => {
    await store.writeJson(
      `${job.jobId}/jobConfig.json`,
      {
        type: 'userSchemaSync',
        createdBy: actor,
        createdOn: new Date().toISOString(),
        options: {},
        data: { categories: [] },
        jobId: job.jobId,
        customerId: customer,
        batchSize: job.answer.batchSize,
        correlationId: job.correlationId,
      },
      1_000_000,
    );
    const types = new Map(
      createDirectorySyncJobTypes({
        database,
        cipher: { open: () => ({}) },
        reader: { readOrgUnitTree: async () => [] },
        categories: { categories: async () => listed },
        cache: {
          increment: async (key) => publications.increment.push(key),
          publish: async (channel, message) =>
            publications.publish.push({
              channel,
              message: JSON.parse(message),
            }),
        },
      }).map((definition) => [definition.type, definition]),
    );
    return new JobStepFrame({ database, store, types });
  };

  /** Build the real orgUnitSync frame with a fixed listing and a fake database. */
  const orgUnitFrame = async ({ store, job, actor, listed, database }) => {
    await store.writeJson(
      `${job.jobId}/jobConfig.json`,
      {
        type: 'orgUnitSync',
        createdBy: actor,
        createdOn: new Date().toISOString(),
        options: {},
        data: { orgUnits: [] },
        jobId: job.jobId,
        customerId: customer,
        batchSize: job.answer.batchSize,
        correlationId: job.correlationId,
      },
      1_000_000,
    );
    const types = new Map(
      createDirectorySyncJobTypes({
        database,
        cipher: { open: () => ({}) },
        reader: { readOrgUnitTree: async () => listed },
        categories: { categories: async () => [] },
        cache: {
          increment: async () => undefined,
          publish: async () => undefined,
        },
      }).map((definition) => [definition.type, definition]),
    );
    return new JobStepFrame({ database, store, types });
  };

  /** Run the real frame through the listing and aggregate steps. */
  const runUserSchemaHead = async ({ frame, job, signal }) => {
    const base = {
      jobId: job.jobId,
      customerId: customer,
      correlationId: job.correlationId,
    };
    const begun = await frame.run(
      { step: 'begin', ...base, kestraExecutionId: randomUUID() },
      signal,
    );
    const request = { ...base, executionId: begun.executionId, attempt: 0 };
    for (const step of ['listFromApi', 'split', 'aggregateDataset'])
      await frame.run({ ...request, step }, signal);
    return { base, executionId: begun.executionId, request };
  };

  await check(
    'D1: the orgUnitSync row admits platform-users:manage, devices:read, and users:write in the four cases',
    async () => {
      const row = await adminRow(
        `SELECT type,kind,entity_type,display_prefix,start_permissions,cancel_permission,
          coverage_action,coverage_any_actions FROM cc.job_type_kinds WHERE type='orgUnitSync'`,
      );
      assert.deepEqual(row, {
        type: 'orgUnitSync',
        kind: 'inventory-refresh',
        entity_type: 'device',
        display_prefix: 'REF',
        start_permissions: [
          'platform-users:manage',
          'devices:read',
          'users:write',
        ],
        cancel_permission: 'jobs:manage',
        coverage_action: null,
        coverage_any_actions: [
          'platform-users:manage',
          'devices:read',
          'users:write',
        ],
      });
      // A principal with only platform-users:manage starts the job.
      const manager = await principal('manager');
      await grant(manager, 'platform-users:manage');
      const managed = await start(manager);
      assert.equal(managed.answer.displayId.startsWith('REF-'), true);
      assert.equal(
        (
          await adminRow(
            'SELECT kind,entity_type,scope_kind,requested_by FROM cc.jobs WHERE job_id=$1',
            [managed.jobId],
          )
        ).requested_by,
        manager,
      );
      // A principal with only scoped devices:read starts the job.
      const scoped = await scopedReader(`${rootPath}/Scope`);
      const scopedJob = await start(scoped);
      assert.equal(scopedJob.answer.displayId.startsWith('REF-'), true);
      // S4-B2 adds users:write so a person with User Write alone can refresh the picker.
      const userWriter = await principal('user-writer');
      await grant(userWriter, 'users:write');
      const userJob = await start(userWriter);
      assert.equal(userJob.answer.displayId.startsWith('REF-'), true);
      // A principal with neither action is refused with the existing refusal code.
      const neither = await principal('neither');
      await grant(neither, 'jobs:read');
      await rejectDetail(start(neither), '22023', 'permission-changed');
      const none = await admin('SELECT 1 FROM cc.jobs WHERE requested_by=$1', [
        neither,
      ]);
      assert.equal(none.length, 0, 'a refused start writes no job row');
      // One existing single-action type keeps its merged admission and refusal.
      const reader = await principal('device-reader');
      await grant(reader, 'devices:read', { kind: 'platform' });
      const sync = await start(reader, 'deviceSync');
      assert.equal(sync.answer.displayId.startsWith('REF-'), true);
      await rejectDetail(
        start(manager, 'deviceSync'),
        '22023',
        'permission-changed',
      );
      // The scoped reader also passes the single-action type, as it did before this change.
      const scopedSync = await start(scoped, 'deviceSync');
      assert.equal(scopedSync.answer.displayId.startsWith('REF-'), true);
    },
  );

  await check(
    'D2: an apply publishes, stores the listing time, records the event, and reports a changed path',
    async () => {
      const actor = await principal('apply');
      await grant(actor, 'platform-users:manage');
      const job = await start(actor);
      const at = await readAt(1000);
      const answer = await apply(job.jobId, tree, at);
      assert.equal(answer.applied, true);
      assert.equal(answer.pathChanged, false);
      assert.equal(answer.hierarchy.revision, 1);
      assert.equal(answer.hierarchy.unitCount, 2);
      assert.equal(answer.hierarchy.failure, null);
      const stored = await adminRow(
        `SELECT refreshed_at=$2::timestamptz AS equal,unit_count
           FROM cc.org_unit_hierarchy WHERE customer_id=$1`,
        [customer, at],
      );
      assert.equal(stored.equal, true);
      assert.equal(stored.unit_count, 2);
      const units = await admin(
        `SELECT org_unit_id,org_unit_path,parent_org_unit_id,name
           FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_path`,
        [customer],
      );
      assert.deepEqual(units, [
        {
          org_unit_id: rootId,
          org_unit_path: rootPath,
          parent_org_unit_id: null,
          name: 'Directory',
        },
        {
          org_unit_id: childId,
          org_unit_path: childPath,
          parent_org_unit_id: rootId,
          name: 'Child',
        },
      ]);
      const events = await admin(
        `SELECT event,actor_id,resource_scope FROM cc.security_events
          WHERE correlation_id=$1`,
        [job.correlationId],
      );
      assert.deepEqual(events, [
        {
          event: 'org-units-refreshed',
          actor_id: actor,
          resource_scope: { kind: 'platform' },
        },
      ]);

      // An added unit is not a changed path, and the revision moves.
      const addedJob = await start(actor);
      const addedAnswer = await apply(
        addedJob.jobId,
        [root, child, added],
        await readAt(2000),
      );
      assert.equal(addedAnswer.applied, true);
      assert.equal(addedAnswer.pathChanged, false);
      assert.equal(addedAnswer.hierarchy.revision, 2);

      // A name change alone is not a changed path and does not move the revision.
      const namedJob = await start(actor);
      const namedAnswer = await apply(
        namedJob.jobId,
        [root, { ...child, name: 'Child Two' }, added],
        await readAt(3000),
      );
      assert.equal(namedAnswer.applied, true);
      assert.equal(namedAnswer.pathChanged, false);
      assert.equal(namedAnswer.hierarchy.revision, 2);

      // A removed unit is not a changed path.
      const removedJob = await start(actor);
      const removedAnswer = await apply(
        removedJob.jobId,
        [root, { ...child, name: 'Child Two' }],
        await readAt(4000),
      );
      assert.equal(removedAnswer.applied, true);
      assert.equal(removedAnswer.pathChanged, false);
      assert.equal(removedAnswer.hierarchy.revision, 3);

      // A kept unit with another path is a changed path.
      const renamedJob = await start(actor);
      const renamedAnswer = await apply(
        renamedJob.jobId,
        [root, { ...child, name: 'Child Two', orgUnitPath: renamedPath }],
        await readAt(5000),
      );
      assert.equal(renamedAnswer.applied, true);
      assert.equal(renamedAnswer.pathChanged, true);
      assert.equal(renamedAnswer.hierarchy.revision, 4);
    },
  );

  await check(
    'D3: an older listing changes no unit, no hierarchy row, and no event',
    async () => {
      const actor = await principal('older');
      await grant(actor, 'platform-users:manage');
      const first = await start(actor);
      const later = await readAt(3000);
      await apply(first.jobId, tree, later);
      const before = await adminRow(
        'SELECT revision,refreshed_at,unit_count FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      );
      const eventsBefore = await admin(
        'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1 AND actor_id=$2',
        ['org-units-refreshed', actor],
      );
      const older = await start(actor);
      const answer = await apply(older.jobId, [root], await readAt(1000));
      assert.equal(answer.applied, false);
      assert.equal(answer.pathChanged, false);
      assert.equal(answer.hierarchy.revision, before.revision);
      const after = await adminRow(
        'SELECT revision,refreshed_at,unit_count FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      );
      assert.deepEqual(after, before);
      const units = await admin(
        'SELECT org_unit_id FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_id',
        [customer],
      );
      assert.deepEqual(
        units.map((row) => row.org_unit_id),
        [childId, rootId],
      );
      const eventsAfter = await admin(
        'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1 AND actor_id=$2',
        ['org-units-refreshed', actor],
      );
      assert.equal(eventsAfter[0].n, eventsBefore[0].n);
      const olderEvents = await admin(
        'SELECT 1 FROM cc.security_events WHERE correlation_id=$1',
        [older.correlationId],
      );
      assert.equal(olderEvents.length, 0);
      // A listing at the stored read time is not older, so it applies.
      const equalJob = await start(actor);
      const equal = await apply(equalJob.jobId, tree, later);
      assert.equal(equal.applied, true);
    },
  );

  await check(
    'D4: the fence refuses a missing job, another customer, and another type before any write',
    async () => {
      const actor = await principal('fence');
      await grant(actor, 'platform-users:manage');
      const job = await start(actor);
      await rejectCode(apply(randomUUID(), tree, await readAt(1000)), '22023');
      await rejectCode(
        apply(job.jobId, tree, await readAt(1000), 'C0othercustomer'),
        '22023',
      );
      // Another type: the apply must refuse before the publish writes any unit.
      const reader = await principal('fence-reader');
      await grant(reader, 'devices:read', { kind: 'platform' });
      const otherType = await start(reader, 'deviceSync');
      await rejectCode(
        apply(otherType.jobId, tree, await readAt(1000)),
        '22023',
      );
      const units = await admin(
        'SELECT 1 FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, rootId],
      );
      assert.equal(units.length, 0);
      const hierarchy = await admin(
        'SELECT 1 FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      );
      assert.equal(
        hierarchy.length,
        savedHierarchy ? 1 : 0,
        'the refused apply creates no hierarchy row',
      );
      const events = await admin(
        'SELECT 1 FROM cc.security_events WHERE correlation_id=ANY($1::uuid[])',
        [[job.correlationId, otherType.correlationId]],
      );
      assert.equal(events.length, 0);
    },
  );

  await check(
    'D5: a replaced connection refuses the apply and writes nothing',
    async () => {
      const actor = await principal('generation');
      await grant(actor, 'platform-users:manage');
      const job = await start(actor);
      const jobGeneration = (
        await adminRow('SELECT generation FROM cc.jobs WHERE job_id=$1', [
          job.jobId,
        ])
      ).generation;
      await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
        job.jobId,
        jobGeneration + 1,
      ]);
      await rejectDetail(
        apply(job.jobId, tree, await readAt(1000)),
        'P0001',
        'credential-changed',
      );
      const units = await admin(
        'SELECT 1 FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, rootId],
      );
      assert.equal(units.length, 0);
      const events = await admin(
        'SELECT 1 FROM cc.security_events WHERE correlation_id=$1',
        [job.correlationId],
      );
      assert.equal(events.length, 0);
      // A disconnected connection refuses with its own detail.
      await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
        job.jobId,
        jobGeneration,
      ]);
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      );
      await rejectDetail(
        apply(job.jobId, tree, await readAt(1000)),
        'P0001',
        'connection-disconnected',
      );
      await admin(
        'UPDATE cc.google_connection SET active=true WHERE singleton',
      );
    },
  );

  await check(
    'D6: an invalid request or tree raises 22023 and writes nothing',
    async () => {
      const actor = await principal('invalid');
      await grant(actor, 'platform-users:manage');
      const job = await start(actor);
      await rejectCode(
        call('SELECT cc.apply_org_unit_sync($1,$2,$3,$4,$5) AS result', [
          customer,
          job.jobId,
          JSON.stringify(tree),
          null,
          'missing',
        ]),
        '22023',
      );
      await rejectCode(
        apply(
          job.jobId,
          [unit(rootId, 'Root', 'no-slash', null)],
          await readAt(1000),
        ),
        '22023',
      );
      await rejectCode(apply(job.jobId, [], await readAt(1000)), '22023');
      const units = await admin(
        'SELECT 1 FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, rootId],
      );
      assert.equal(units.length, 0);
    },
  );

  await check(
    'D8: a changed baseline is refused and a retried job read replays its accepted decision',
    async () => {
      const actor = await principal('replay');
      await grant(actor, 'platform-users:manage');
      const job = await start(actor);
      const at = await readAt(2000);
      const baseline = (
        await adminRow(
          'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      assert.match(baseline, /^[0-9a-f]{64}$/);
      const stale = await apply(job.jobId, tree, at, customer, '0'.repeat(64));
      assert.equal(stale.applied, false);
      assert.equal(stale.baselineChanged, true);
      const noUnits = await adminRow(
        'SELECT count(*)::int AS n FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[])',
        [customer, [rootId, childId]],
      );
      assert.equal(noUnits.n, 0);
      const none = await adminRow(
        'SELECT count(*)::int AS n FROM cc.org_unit_sync_applies WHERE job_id=$1',
        [job.jobId],
      );
      assert.equal(none.n, 0);
      const accepted = await apply(job.jobId, tree, at, customer, baseline);
      assert.equal(accepted.applied, true);
      assert.equal(accepted.baselineFingerprint, baseline);
      // A newer read advances the stored tree; the retried old job read still replays its decision.
      const other = await start(actor);
      const later = await readAt(9000);
      const otherAnswer = await apply(other.jobId, tree, later);
      assert.equal(otherAnswer.applied, true);
      const retry = await apply(job.jobId, tree, at, customer, '0'.repeat(64));
      assert.equal(retry.applied, true);
      assert.equal(retry.pathChanged, accepted.pathChanged);
      assert.equal(retry.baselineFingerprint, baseline);
      const applies = await admin(
        'SELECT job_id,baseline_fingerprint,path_changed FROM cc.org_unit_sync_applies WHERE job_id=$1',
        [job.jobId],
      );
      assert.deepEqual(applies, [
        {
          job_id: job.jobId,
          baseline_fingerprint: baseline,
          path_changed: accepted.pathChanged,
        },
      ]);
      const columns = await admin(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema='cc' AND table_name='org_unit_sync_applies' ORDER BY column_name`,
      );
      assert.deepEqual(
        columns.map((column) => column.column_name),
        [
          'applied_at',
          'baseline_fingerprint',
          'customer_id',
          'job_id',
          'path_changed',
          'read_at',
        ],
      );
      // The hash covers a path change.
      await admin(
        'UPDATE cc.org_units SET org_unit_path=$3 WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, rootId, `${rootPath}-moved`],
      );
      const changed = (
        await adminRow(
          'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      assert.notEqual(changed, baseline);
    },
  );

  await check(
    'D9: a created orgUnitSync job begins for either single-action caller, a both-action control, and refuses a lost authority',
    async () => {
      const manager = await principal('begin-manager');
      await grant(manager, 'platform-users:manage');
      const reader = await principal('begin-reader');
      await grant(reader, 'devices:read');
      const scoped = await scopedReader(`${rootPath}/BeginScope`);
      const both = await principal('begin-both');
      await grant(both, 'platform-users:manage');
      await grant(both, 'devices:read');
      const revoked = await principal('begin-revoked');
      await grant(revoked, 'devices:read');
      const begin = (jobId) =>
        call('SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result', [
          customer,
          jobId,
          'start',
          `kestra-${randomUUID()}`,
          ['listFromApi', 'aggregateDataset', 'updateEntityCacheAggregate'],
        ]);
      for (const [label, actor] of [
        ['platform-users:manage', manager],
        ['devices:read', reader],
        ['scoped devices:read', scoped],
        ['both actions', both],
      ]) {
        const job = await start(actor);
        const answer = await begin(job.jobId);
        assert.equal(
          answer.failure,
          undefined,
          `${label}: begin admits the job`,
        );
        assert.equal(answer.number, 1, `${label}: the execution is numbered`);
        const row = await adminRow(
          'SELECT trigger,status,failure FROM cc.job_executions WHERE execution_id=$1',
          [answer.executionId],
        );
        assert.deepEqual(
          row,
          { trigger: 'start', status: 'queued', failure: null },
          `${label}: the admitted execution is queued`,
        );
      }
      const lost = await start(revoked);
      await admin(
        "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
        [revoked],
      );
      const refused = await begin(lost.jobId);
      assert.equal(refused.failure, 'permission-changed');
      const stored = await adminRow(
        'SELECT trigger,status,failure FROM cc.job_executions WHERE execution_id=$1',
        [refused.executionId],
      );
      assert.deepEqual(stored, {
        trigger: 'start',
        status: 'queued',
        failure: 'permission-changed',
      });
    },
  );

  await check(
    'D7: the runtime role executes the function and PUBLIC and another role hold no grant',
    async () => {
      for (const [role, signature, allowed] of [
        ['cc-app', 'cc.org_unit_tree_fingerprint(text)', true],
        ['public', 'cc.org_unit_tree_fingerprint(text)', false],
        ['cc-kestra', 'cc.org_unit_tree_fingerprint(text)', false],
        [
          'cc-app',
          'cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text)',
          true,
        ],
        [
          'public',
          'cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text)',
          false,
        ],
        [
          'cc-kestra',
          'cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text)',
          false,
        ],
        [
          'cc-app',
          'cc.create_job(uuid,integer,text,uuid,text,text,integer,text[],uuid,integer,text)',
          true,
        ],
      ]) {
        const row = await adminRow(
          'SELECT has_function_privilege($1,$2,$3) AS allowed',
          [role, signature, 'EXECUTE'],
        );
        assert.equal(row.allowed, allowed, `${role} on ${signature}`);
      }
      const table = await adminRow(
        "SELECT has_table_privilege('cc-app','cc.org_unit_sync_applies','SELECT') AS allowed",
      );
      assert.equal(table.allowed, false, 'cc-app holds no table grant');
      const column = await adminRow(
        `SELECT 1 AS present FROM information_schema.columns
          WHERE table_schema='cc' AND table_name='job_type_kinds' AND column_name='coverage_any_actions'`,
      );
      assert.equal(column.present, 1);
    },
  );

  await check(
    'U1: the userSchemaSync row, its apply function, and its grants are set',
    async () => {
      const row = await adminRow(
        `SELECT type,kind,entity_type,display_prefix,number_sequence::regclass::text AS number_sequence,
          start_permissions,cancel_permission,coverage_action,coverage_any_actions
          FROM cc.job_type_kinds WHERE type='userSchemaSync'`,
      );
      assert.deepEqual(row, {
        type: 'userSchemaSync',
        kind: 'inventory-refresh',
        entity_type: 'user',
        display_prefix: 'REF',
        number_sequence: 'cc.job_number_ref',
        start_permissions: ['users:read'],
        cancel_permission: 'jobs:manage',
        coverage_action: 'users:read',
        coverage_any_actions: null,
      });
      const signature =
        'cc.apply_user_schema_sync(text,uuid,jsonb,timestamptz,text)';
      const fn = await adminRow(
        `SELECT p.prosecdef,
            EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS fixed,
            has_function_privilege('cc-app',$1,'EXECUTE') AS runtime,
            has_function_privilege('public',$1,'EXECUTE') AS open,
            has_function_privilege('cc-kestra',$1,'EXECUTE') AS kestra,
            has_function_privilege('pg_monitor',$1,'EXECUTE') AS other
           FROM pg_proc p WHERE p.oid=$1::regprocedure`,
        [signature],
      );
      assert.equal(fn?.prosecdef, true, 'apply definer');
      assert.equal(fn?.fixed, true, 'apply search path');
      assert.equal(fn?.runtime, true, 'apply cc-app');
      assert.equal(fn?.open, false, 'apply PUBLIC');
      assert.equal(fn?.kestra, false, 'apply another role');
      assert.equal(fn?.other, false, 'apply another role');
      const fingerprint = await adminRow(
        `SELECT p.prosecdef,
            EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS fixed,
            has_function_privilege('cc-app',$1,'EXECUTE') AS runtime,
            has_function_privilege('public',$1,'EXECUTE') AS open,
            has_function_privilege('cc-kestra',$1,'EXECUTE') AS kestra,
            has_function_privilege('pg_monitor',$1,'EXECUTE') AS other
           FROM pg_proc p WHERE p.oid=$1::regprocedure`,
        ['cc.user_attribute_category_fingerprint(text)'],
      );
      assert.equal(fingerprint?.prosecdef, true, 'fingerprint definer');
      assert.equal(fingerprint?.fixed, true, 'fingerprint search path');
      assert.equal(fingerprint?.runtime, true, 'fingerprint cc-app');
      assert.equal(fingerprint?.open, false, 'fingerprint PUBLIC');
      assert.equal(fingerprint?.kestra, false, 'fingerprint another role');
      assert.equal(fingerprint?.other, false, 'fingerprint another role');
      const columns = await admin(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema='cc' AND table_name='user_schema_sync_applies'
          ORDER BY ordinal_position`,
      );
      assert.deepEqual(
        columns.map((row) => row.column_name),
        [
          'job_id',
          'read_at',
          'customer_id',
          'baseline_fingerprint',
          'applied_at',
        ],
        'the accepted decision table holds permitted metadata only',
      );
      const table = await adminRow(
        "SELECT has_table_privilege('cc-app','cc.user_schema_sync_applies','SELECT') AS runtime, has_table_privilege('public','cc.user_schema_sync_applies','SELECT') AS open",
      );
      assert.equal(table.runtime, false, 'cc-app holds no table grant');
      assert.equal(table.open, false, 'PUBLIC holds no table grant');
      const confirm = await adminRow(
        `SELECT EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS fixed,
            has_function_privilege('cc-app',$1,'EXECUTE') AS runtime,
            has_function_privilege('public',$1,'EXECUTE') AS open
           FROM pg_proc p WHERE p.oid=$1::regprocedure`,
        [
          'cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean)',
        ],
      );
      assert.equal(confirm.fixed, true, 'confirm search path');
      assert.equal(confirm.runtime, true, 'confirm cc-app');
      assert.equal(confirm.open, false, 'confirm PUBLIC');
    },
  );

  await check(
    'U2: only users:read coverage starts userSchemaSync, including an OU-scoped holder (G12)',
    async () => {
      const none = await principal('schema-none');
      await grant(none, 'jobs:read');
      await rejectDetail(
        start(none, 'userSchemaSync'),
        '22023',
        'permission-changed',
      );
      const jobsNone = await admin(
        'SELECT 1 FROM cc.jobs WHERE requested_by=$1',
        [none],
      );
      assert.equal(jobsNone.length, 0, 'a refused start writes no job row');
      await rejectCode(
        call('SELECT cc.read_user_attribute_categories($1,$2) AS result', [
          none,
          1,
        ]),
        '42501',
      );
      const scoped = await scopedUserReader(`${rootPath}/Users`);
      const scopedJob = await start(scoped, 'userSchemaSync');
      assert.equal(scopedJob.answer.displayId.startsWith('REF-'), true);
      const stored = await adminRow(
        'SELECT kind,entity_type,requested_by FROM cc.jobs WHERE job_id=$1',
        [scopedJob.jobId],
      );
      assert.deepEqual(stored, {
        kind: 'inventory-refresh',
        entity_type: 'user',
        requested_by: scoped,
      });
      const scopedRead = await call(
        'SELECT cc.read_user_attribute_categories($1,$2) AS result',
        [scoped, 1],
      );
      assert.equal(Array.isArray(scopedRead.categories), true);
      const reader = await principal('schema-reader');
      await grant(reader, 'users:read');
      const readJob = await start(reader, 'userSchemaSync');
      assert.equal(readJob.answer.displayId.startsWith('REF-'), true);
    },
  );

  await check(
    'U3: an apply replaces the whole set at the read time, and an older state read writes nothing (G2)',
    async () => {
      const reader = await principal('schema-apply');
      await grant(reader, 'users:read');
      const one = category('u-schema-1', 'SchemaOne', 'etag-1', 'GradeLevel');
      const two = category('u-schema-2', 'SchemaTwo', 'etag-2', 'HireDate');
      const t0 = await dbTime("- interval '10 minutes'");
      await storeSet([one], t0);
      const job = await start(reader, 'userSchemaSync');
      const t1 = await dbTime("- interval '5 minutes'");
      const baselineOne = (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      const applied = await applySchema(job.jobId, [two], t1);
      assert.deepEqual(applied, {
        applied: true,
        baselineFingerprint: baselineOne,
      });
      const rows = await cacheRows();
      assert.deepEqual(
        rows.map((row) => row.schema_id),
        ['u-schema-2'],
      );
      assert.equal(rows[0].schema_name, 'SchemaTwo');
      assert.equal(rows[0].display_name, 'SchemaTwo display');
      assert.equal(rows[0].etag, 'etag-2');
      assert.deepEqual(rows[0].fields, two.fields);
      assert.equal(
        (
          await adminRow(
            'SELECT bool_and(read_at=$2::timestamptz) AS equal FROM cc.user_attribute_categories WHERE customer_id=$1 AND removed_at IS NULL',
            [customer, t1],
          )
        ).equal,
        true,
      );
      assert.equal(
        (
          await adminRow(
            'SELECT read_at=$2::timestamptz AS equal FROM cc.user_attribute_category_state WHERE customer_id=$1',
            [customer, t1],
          )
        ).equal,
        true,
      );
      const older = await start(reader, 'userSchemaSync');
      const stale = await applySchema(
        older.jobId,
        [one],
        await dbTime("- interval '8 minutes'"),
      );
      assert.deepEqual(stale, { applied: false });
      const kept = await cacheRows();
      assert.deepEqual(kept, rows);
      assert.equal(
        (
          await adminRow(
            'SELECT read_at=$2::timestamptz AS equal FROM cc.user_attribute_category_state WHERE customer_id=$1',
            [customer, t1],
          )
        ).equal,
        true,
      );
      const equal = await start(reader, 'userSchemaSync');
      const baselineTwo = (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      const same = await applySchema(equal.jobId, [one], t1);
      assert.deepEqual(same, {
        applied: true,
        baselineFingerprint: baselineTwo,
      });
      assert.deepEqual(
        (await cacheRows()).map((row) => row.schema_id),
        ['u-schema-1'],
      );
    },
  );

  await check(
    'U4: a CAT write after the listing time keeps its category (G3)',
    async () => {
      const reader = await principal('schema-rowtime');
      await grant(reader, 'users:read');
      const old = category('u-cat-old', 'SchemaOld', 'etag-old', 'OldField');
      const kept = category(
        'u-cat-keep',
        'SchemaKeep',
        'etag-keep',
        'NewField',
      );
      const t0 = await dbTime("- interval '10 minutes'");
      await storeSet([old], t0);
      // A CAT write of one schema stamps its row with the database clock and leaves state.read_at.
      await admin('SELECT cc.store_user_attribute_category($1,$2::jsonb)', [
        customer,
        JSON.stringify(kept),
      ]);
      const listingAt = await dbTime("- interval '30 seconds'");
      const job = await start(reader, 'userSchemaSync');
      const answer = await applySchema(job.jobId, [old], listingAt);
      assert.deepEqual(answer, { applied: false });
      const rows = await cacheRows();
      assert.deepEqual(
        rows.map((row) => row.schema_id),
        ['u-cat-keep', 'u-cat-old'],
      );
      assert.equal(
        (
          await adminRow(
            'SELECT read_at=$2::timestamptz AS equal FROM cc.user_attribute_category_state WHERE customer_id=$1',
            [customer, t0],
          )
        ).equal,
        true,
        'the state read time stays at the older set time',
      );
      const newer = await dbTime("+ interval '1 second'");
      const baselineKept = (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      const newerJob = await start(reader, 'userSchemaSync');
      const newerAnswer = await applySchema(newerJob.jobId, [old], newer);
      assert.deepEqual(newerAnswer, {
        applied: true,
        baselineFingerprint: baselineKept,
      });
      assert.deepEqual(
        (await cacheRows()).map((row) => row.schema_id),
        ['u-cat-old'],
      );
      assert.equal(
        (
          await adminRow(
            'SELECT bool_and(read_at=$2::timestamptz) AS equal FROM cc.user_attribute_categories WHERE customer_id=$1 AND removed_at IS NULL',
            [customer, newer],
          )
        ).equal,
        true,
      );
    },
  );

  await check(
    'U5: the apply fence refuses a missing job, another customer, and another type before any write (G4)',
    async () => {
      const reader = await principal('schema-fence');
      await grant(reader, 'users:read');
      const job = await start(reader, 'userSchemaSync');
      const seeded = category(
        'u-fence',
        'SchemaFence',
        'etag-fence',
        'FenceField',
      );
      await storeSet([seeded], await dbTime("- interval '10 minutes'"));
      const beforeRows = await cacheRows();
      const beforeState = await cacheState();
      const listing = category(
        'u-fence-new',
        'SchemaFenceNew',
        'etag-fence-new',
        'OtherField',
      );
      await rejectCode(
        applySchema(randomUUID(), [listing], await dbTime()),
        '22023',
      );
      await rejectCode(
        applySchema(job.jobId, [listing], await dbTime(), 'C0othercustomer'),
        '22023',
      );
      const manager = await principal('schema-fence-manager');
      await grant(manager, 'platform-users:manage');
      const otherType = await start(manager, 'orgUnitSync');
      await rejectCode(
        applySchema(otherType.jobId, [listing], await dbTime()),
        '22023',
      );
      const deviceReader = await principal('schema-fence-device');
      await grant(deviceReader, 'devices:read', { kind: 'platform' });
      const deviceJob = await start(deviceReader, 'deviceSync');
      await rejectCode(
        applySchema(deviceJob.jobId, [listing], await dbTime()),
        '22023',
      );
      assert.deepEqual(await cacheRows(), beforeRows);
      assert.deepEqual(await cacheState(), beforeState);
    },
  );

  await check(
    'U6: a replaced connection refuses the apply and writes nothing (G5)',
    async () => {
      const reader = await principal('schema-generation');
      await grant(reader, 'users:read');
      const job = await start(reader, 'userSchemaSync');
      const seeded = category('u-gen', 'SchemaGen', 'etag-gen', 'GenField');
      const t0 = await dbTime("- interval '10 minutes'");
      await storeSet([seeded], t0);
      const beforeRows = await cacheRows();
      const changed = category(
        'u-gen-new',
        'SchemaGenNew',
        'etag-new',
        'NewField',
      );
      const jobGeneration = (
        await adminRow('SELECT generation FROM cc.jobs WHERE job_id=$1', [
          job.jobId,
        ])
      ).generation;
      await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
        job.jobId,
        jobGeneration + 1,
      ]);
      await rejectDetail(
        applySchema(job.jobId, [changed], await dbTime()),
        'P0001',
        'credential-changed',
      );
      await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
        job.jobId,
        jobGeneration,
      ]);
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      );
      try {
        await rejectDetail(
          applySchema(job.jobId, [changed], await dbTime()),
          'P0001',
          'connection-disconnected',
        );
      } finally {
        await admin(
          'UPDATE cc.google_connection SET active=true WHERE singleton',
        );
      }
      assert.deepEqual(await cacheRows(), beforeRows);
      const state = await adminRow(
        'SELECT read_at=$2::timestamptz AS equal FROM cc.user_attribute_category_state WHERE customer_id=$1',
        [customer, t0],
      );
      assert.equal(state.equal, true);
    },
  );

  await check(
    'U7: an invalid request or category set raises 22023 and writes nothing',
    async () => {
      const reader = await principal('schema-invalid');
      await grant(reader, 'users:read');
      const job = await start(reader, 'userSchemaSync');
      const seeded = category('u-inv', 'SchemaInv', 'etag-inv', 'InvField');
      await storeSet([seeded], await dbTime("- interval '10 minutes'"));
      const beforeRows = await cacheRows();
      const baseline = (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      await rejectCode(
        call(
          'SELECT cc.apply_user_schema_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
          [customer, job.jobId, JSON.stringify([]), null, baseline],
        ),
        '22023',
      );
      await rejectCode(
        call(
          'SELECT cc.apply_user_schema_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
          [customer, job.jobId, JSON.stringify({}), await dbTime(), baseline],
        ),
        '22023',
      );
      await rejectCode(
        call(
          'SELECT cc.apply_user_schema_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
          [customer, job.jobId, JSON.stringify([]), await dbTime(), null],
        ),
        '22023',
      );
      await rejectCode(
        applySchema(
          job.jobId,
          [
            {
              schemaId: 'u-bad',
              schemaName: 'Bad',
              displayName: 'Bad',
              etag: 'e',
              fields: [],
            },
          ],
          await dbTime(),
        ),
        '22023',
      );
      assert.deepEqual(await cacheRows(), beforeRows);
    },
  );

  await check(
    'U8: a confirm with an unchanged set answers ready across a whole-set replacement (t_db9e2750)',
    async () => {
      const actor = await principal('schema-confirm');
      await grant(actor, 'users:schema-manage');
      const set = [
        category('u-cf-1', 'SchemaCfOne', 'etag-cf-1', 'CfFieldOne'),
        category('u-cf-2', 'SchemaCfTwo', 'etag-cf-2', 'CfFieldTwo'),
      ];
      await storeSet(set, await dbTime("- interval '15 minutes'"));
      const future = (
        await adminRow(
          "SELECT (clock_timestamp()+interval '10 minutes')::text AS at",
        )
      ).at;
      const plan = (action, schemaId, baseEtag) => ({
        createdBy: actor,
        permissionVersion: 1,
        expiresAt: future,
        action,
        schemaId,
        schemaName: 'SchemaCf',
        baseEtag,
      });
      const confirm = (action, schemaId, baseEtag) =>
        runtime
          .query(
            `SELECT cc.begin_user_category_confirm($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result`,
            [
              actor,
              1,
              customer,
              connection.generation,
              randomUUID(),
              JSON.stringify(plan(action, schemaId, baseEtag)),
              true,
              true,
            ],
          )
          .then((answer) => answer.rows[0].result);

      for (const [action, schemaId, baseEtag] of [
        ['edit-category', 'u-cf-1', 'etag-cf-1'],
        ['delete-category', 'u-cf-2', 'etag-cf-2'],
      ]) {
        // Session B replaces the whole set with the same rows under the category set lock,
        // without the global access lock, as a whole-set replacement does.
        const replacedAt = await dbTime("- interval '5 minutes'");
        await migrator.query('BEGIN');
        try {
          await migrator.query(
            "SELECT pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext($1))",
            [customer],
          );
          await migrator.query(
            'SELECT cc.store_user_attribute_categories($1,$2::jsonb,$3::timestamptz)',
            [customer, JSON.stringify(set), replacedAt],
          );
          let settled = false;
          const pending = confirm(action, schemaId, baseEtag).then((result) => {
            settled = true;
            return result;
          });
          await new Promise((resolve) => setTimeout(resolve, 75));
          assert.equal(
            settled,
            false,
            `${action} waits on the category set lock`,
          );
          await migrator.query('COMMIT');
          const result = await pending;
          assert.equal(
            result.outcome,
            'ready',
            `${action} accepts the unchanged set`,
          );
        } finally {
          await migrator.query('ROLLBACK').catch(() => undefined);
        }
      }
      // The changed-etag refusal controls stay.
      assert.equal(
        (await confirm('edit-category', 'u-cf-1', 'etag-old')).outcome,
        'category-changed',
      );
      assert.equal(
        (await confirm('delete-category', 'u-cf-2', 'etag-old')).outcome,
        'category-changed',
      );
      const reader = await principal('schema-confirm-reader');
      await grant(reader, 'users:read');
      const job = await start(reader, 'userSchemaSync');
      await applySchema(
        job.jobId,
        [
          category('u-cf-1', 'SchemaCfOne', 'etag-cf-1b', 'CfFieldOne'),
          category('u-cf-2', 'SchemaCfTwo', 'etag-cf-2', 'CfFieldTwo'),
        ],
        await dbTime(),
      );
      assert.equal(
        (await confirm('edit-category', 'u-cf-1', 'etag-cf-1')).outcome,
        'category-changed',
      );
    },
  );

  await check(
    'U9: the real frame binds the diff and publication to the accepted baseline for both interleavings (R1)',
    async () => {
      const reader = await principal('schema-frame-interleave');
      await grant(reader, 'users:read');
      const baseCategory = category(
        'u-frame-1',
        'SchemaFrame',
        'etag-Before',
        'FrameField',
      );
      const stateCategory = (displayName, etag) => ({
        ...baseCategory,
        displayName,
        etag,
      });
      const before = stateCategory('Before', 'etag-Before');
      const listed = stateCategory('Listed', 'etag-Listed');
      const interleaved = stateCategory('Interleaved', 'etag-Interleaved');

      const run = async ({ listing, interleaving }) => {
        const root = await mkdtemp(join(tmpdir(), 'cc-directory-frame-'));
        try {
          const store = await createJobFileStore({ location: root });
          await storeSet([before], await dbTime("- interval '10 minutes'"));
          const job = await start(reader, 'userSchemaSync');
          const publications = { increment: [], publish: [] };
          const database = frameDatabase();
          const frame = await userSchemaFrame({
            store,
            job,
            actor: reader,
            listed: [listing],
            publications,
            database,
          });
          const signal = AbortSignal.timeout(30_000);
          const { base, executionId, request } = await runUserSchemaHead({
            frame,
            job,
            signal,
          });
          const aggregate = await store.readJson(
            batchResultsPath(job.jobId, executionId, 'aggregateDataset', 0),
            1_000_000,
          );
          const other = await start(reader, 'userSchemaSync');
          const otherAnswer = await applySchema(
            other.jobId,
            [interleaving],
            await dbTime("- interval '1 minute'"),
          );
          assert.equal(
            otherAnswer.applied,
            true,
            'the interleaved category set commits',
          );
          const outcome = await frame.run(
            { ...request, step: 'updateEntityCacheAggregate' },
            signal,
          );
          assert.equal(outcome.outcome, 'succeeded');
          const final = await frame.run(
            { step: 'finalize', ...base, executionId },
            signal,
          );
          const results = await store.readJson(
            resultsPath(job.jobId, executionId),
            1_000_000,
          );
          return {
            aggregate,
            final,
            results,
            publications,
            stored: await cacheRows(),
          };
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      };

      const changed = await run({
        listing: before,
        interleaving: interleaved,
      });
      assert.deepEqual(
        changed.aggregate.success,
        [],
        'the stale aggregate saw no change',
      );
      assert.equal(changed.stored[0].display_name, 'Before');
      assert.deepEqual(changed.results.success, [
        {
          'u-frame-1': {
            displayName: 'Before',
            etag: 'etag-Before',
          },
        },
      ]);
      assert.equal(changed.publications.increment.length, 1);
      assert.equal(changed.publications.publish.length, 1);
      assert.equal(changed.final.status, 'completed');
      assert.equal(changed.final.successCount, 1);

      const unchanged = await run({ listing: listed, interleaving: listed });
      assert.deepEqual(unchanged.aggregate.success, [
        {
          'u-frame-1': {
            displayName: 'Listed',
            etag: 'etag-Listed',
          },
        },
      ]);
      assert.equal(unchanged.stored[0].display_name, 'Listed');
      assert.deepEqual(unchanged.results.success, []);
      assert.equal(unchanged.publications.increment.length, 0);
      assert.equal(unchanged.publications.publish.length, 0);
      assert.equal(unchanged.final.status, 'completed');
      assert.equal(unchanged.final.successCount, 0);
    },
  );

  await check(
    'U10: the real frame replays the accepted decision after a lost SQL answer and keeps newer cache (R2)',
    async () => {
      const reader = await principal('schema-frame-lost');
      await grant(reader, 'users:read');
      const baseCategory = category(
        'u-lost-1',
        'SchemaLost',
        'etag-Before',
        'LostField',
      );
      const before = { ...baseCategory, displayName: 'Before' };
      const listed = {
        ...baseCategory,
        displayName: 'Listed',
        etag: 'etag-Listed',
      };
      const newer = {
        ...baseCategory,
        displayName: 'Newer',
        etag: 'etag-Newer',
      };
      const root = await mkdtemp(join(tmpdir(), 'cc-directory-frame-lost-'));
      try {
        const store = await createJobFileStore({ location: root });
        await storeSet([before], await dbTime("- interval '10 minutes'"));
        const beforeFingerprint = (
          await adminRow(
            'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
            [customer],
          )
        ).fingerprint;
        const job = await start(reader, 'userSchemaSync');
        const publications = { increment: [], publish: [] };
        const database = frameDatabase({ loseFirstApply: true });
        const frame = await userSchemaFrame({
          store,
          job,
          actor: reader,
          listed: [listed],
          publications,
          database,
        });
        const signal = AbortSignal.timeout(30_000);
        const { base, executionId, request } = await runUserSchemaHead({
          frame,
          job,
          signal,
        });
        await assert.rejects(
          frame.run({ ...request, step: 'updateEntityCacheAggregate' }, signal),
          /job-step-unavailable/,
        );
        assert.equal(
          (await cacheRows())[0].display_name,
          'Listed',
          'the first apply committed',
        );
        const newerJob = await start(reader, 'userSchemaSync');
        const newerAnswer = await applySchema(
          newerJob.jobId,
          [newer],
          await dbTime("+ interval '1 second'"),
        );
        assert.equal(newerAnswer.applied, true, 'the newer set commits');
        const outcome = await frame.run(
          { ...request, step: 'updateEntityCacheAggregate' },
          signal,
        );
        assert.equal(outcome.outcome, 'succeeded');
        const final = await frame.run(
          { step: 'finalize', ...base, executionId },
          signal,
        );
        assert.equal(final.status, 'completed');
        assert.equal(final.successCount, 1);
        const results = await store.readJson(
          resultsPath(job.jobId, executionId),
          1_000_000,
        );
        assert.deepEqual(results.success, [
          {
            'u-lost-1': {
              displayName: 'Listed',
              etag: 'etag-Listed',
            },
          },
        ]);
        assert.equal(
          (await cacheRows())[0].display_name,
          'Newer',
          'replay preserves the newer set',
        );
        const evidence = await store.readJson(
          batchResultsRoundPath(
            job.jobId,
            executionId,
            'updateEntityCacheAggregate',
            0,
            2,
          ),
          1_000_000,
        );
        assert.equal(evidence.baselineFingerprint, beforeFingerprint);
        assert.deepEqual(evidence.success, results.success);
        const listing = await store.readJson(
          batchResultsPath(job.jobId, executionId, 'listFromApi', 0),
          1_000_000,
        );
        const applies = await admin(
          `SELECT read_at=$2::timestamptz AS same, baseline_fingerprint
             FROM cc.user_schema_sync_applies WHERE job_id=$1`,
          [job.jobId, listing.meta.observedAt],
        );
        assert.equal(applies.length, 1);
        assert.equal(applies[0].baseline_fingerprint, beforeFingerprint);
        assert.equal(applies[0].same, true);
        assert.equal(publications.increment.length, 1);
        assert.equal(publications.publish.length, 1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  await check(
    'U11: the fixture restores a populated category snapshot after success and assertion failure (R4)',
    async () => {
      const startSnapshot = await readCategorySnapshot();
      const populated = [
        category('u-snap-a', 'SchemaSnapA', 'etag-snap-a', 'SnapFieldA'),
        category('u-snap-b', 'SchemaSnapB', 'etag-snap-b', 'SnapFieldB'),
      ];
      await storeSet(populated, await dbTime("- interval '3 minutes'"));
      const snapshot = await readCategorySnapshot();
      assert.equal(snapshot.categories.length, 2);
      const marker = category(
        'u-snap-marker',
        'SchemaSnapMarker',
        'etag-marker',
        'SnapMarker',
      );
      await storeSet([marker], await dbTime());
      await restoreCategorySnapshot(snapshot);
      assert.deepEqual(
        await readCategorySnapshot(),
        snapshot,
        'the snapshot restores after success',
      );
      await storeSet([marker], await dbTime());
      let caught;
      try {
        assert.deepEqual(
          (await cacheRows()).map((row) => row.schema_id),
          ['not-the-marker'],
        );
      } catch (error) {
        caught = error;
      } finally {
        await restoreCategorySnapshot(snapshot);
      }
      assert.equal(caught instanceof assert.AssertionError, true);
      assert.deepEqual(
        await readCategorySnapshot(),
        snapshot,
        'the snapshot restores after an assertion failure',
      );
      await storeSet([marker], await dbTime());
      await clean();
      assert.deepEqual(
        await readCategorySnapshot(),
        startSnapshot,
        'the fixture cleanup restores the suite snapshot',
      );
      const leftovers = await admin(
        `SELECT schema_id FROM cc.user_attribute_categories
          WHERE customer_id=$1 AND schema_id LIKE 'u-snap-%'`,
        [customer],
      );
      assert.deepEqual(leftovers, [], 'the control fixture rows are gone');
    },
  );

  await check(
    'C8 U1: each worker baseline skips stamped rows and matches its SQL fingerprint',
    async () => {
      const manager = await principal('c8-frame-manager');
      await grant(manager, 'platform-users:manage');
      const reader = await principal('c8-frame-reader');
      await grant(reader, 'users:read');
      // A live publish followed by a publish without the added unit stamps its row.
      await admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4)', [
        customer,
        connection.generation,
        JSON.stringify([root, child, added]),
        manager,
      ]);
      await admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4)', [
        customer,
        connection.generation,
        JSON.stringify(tree),
        manager,
      ]);
      const stampedUnit = await adminRow(
        'SELECT removed_at IS NOT NULL AS stamped FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
        [customer, added.orgUnitId],
      );
      assert.equal(
        stampedUnit?.stamped,
        true,
        'the omitted unit keeps its row with removed_at',
      );
      const kept = category(
        'u-c8-kept',
        'SchemaC8Kept',
        'etag-kept',
        'KeptField',
      );
      const removed = category(
        'u-c8-removed',
        'SchemaC8Removed',
        'etag-removed',
        'RemovedField',
      );
      await storeSet([kept, removed], await dbTime("- interval '10 minutes'"));
      await storeSet([kept], await dbTime("- interval '9 minutes'"));
      const stampedCategory = await adminRow(
        'SELECT removed_at IS NOT NULL AS stamped FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
        [customer, 'u-c8-removed'],
      );
      assert.equal(
        stampedCategory?.stamped,
        true,
        'the omitted category keeps its row with removed_at',
      );
      const unitFingerprint = (
        await adminRow(
          'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      const categoryFingerprint = (
        await adminRow(
          'SELECT cc.user_attribute_category_fingerprint($1) AS fingerprint',
          [customer],
        )
      ).fingerprint;
      const rootDir = await mkdtemp(join(tmpdir(), 'cc-c8-frame-'));
      try {
        // The SQL apply answers applied true, not baselineChanged, for each live baseline.
        const unitApplyJob = await start(manager);
        const unitApplyAnswer = await apply(
          unitApplyJob.jobId,
          tree,
          await dbTime(),
          customer,
          unitFingerprint,
        );
        assert.equal(
          unitApplyAnswer.applied,
          true,
          'the unit apply with the live baseline answers applied',
        );
        assert.notEqual(
          unitApplyAnswer.baselineChanged,
          true,
          'the unit apply with the live baseline does not answer baselineChanged',
        );
        const categoryApplyJob = await start(reader, 'userSchemaSync');
        const categoryApplyAnswer = await applySchema(
          categoryApplyJob.jobId,
          [kept],
          await dbTime(),
          customer,
          categoryFingerprint,
        );
        assert.equal(
          categoryApplyAnswer.applied,
          true,
          'the category apply with the live baseline answers applied',
        );
        assert.notEqual(
          categoryApplyAnswer.baselineChanged,
          true,
          'the category apply with the live baseline does not answer baselineChanged',
        );
        const store = await createJobFileStore({ location: rootDir });
        const unitJob = await start(manager);
        const unitFrame = await orgUnitFrame({
          store,
          job: unitJob,
          actor: manager,
          listed: tree,
          database: frameDatabase(),
        });
        const unitSignal = AbortSignal.timeout(30_000);
        const unitHead = await runUserSchemaHead({
          frame: unitFrame,
          job: unitJob,
          signal: unitSignal,
        });
        const unitOutcome = await unitFrame.run(
          { ...unitHead.request, step: 'updateEntityCacheAggregate' },
          unitSignal,
        );
        assert.equal(unitOutcome.outcome, 'succeeded');
        const unitEvidence = await store.readJson(
          batchResultsRoundPath(
            unitJob.jobId,
            unitHead.executionId,
            'updateEntityCacheAggregate',
            0,
            2,
          ),
          1_000_000,
        );
        assert.deepEqual(
          unitEvidence.success,
          [],
          'the unit diff reports no stamped removal',
        );
        assert.equal(unitEvidence.baselineFingerprint, unitFingerprint);
        const unitApply = await adminRow(
          'SELECT baseline_fingerprint FROM cc.org_unit_sync_applies WHERE job_id=$1',
          [unitJob.jobId],
        );
        assert.equal(
          unitApply?.baseline_fingerprint,
          unitFingerprint,
          'the apply accepted the live SQL fingerprint',
        );

        const categoryJob = await start(reader, 'userSchemaSync');
        const publications = { increment: [], publish: [] };
        const categoryFrame = await userSchemaFrame({
          store,
          job: categoryJob,
          actor: reader,
          listed: [kept],
          publications,
          database: frameDatabase(),
        });
        const categorySignal = AbortSignal.timeout(30_000);
        const categoryHead = await runUserSchemaHead({
          frame: categoryFrame,
          job: categoryJob,
          signal: categorySignal,
        });
        const categoryOutcome = await categoryFrame.run(
          { ...categoryHead.request, step: 'updateEntityCacheAggregate' },
          categorySignal,
        );
        assert.equal(categoryOutcome.outcome, 'succeeded');
        const categoryEvidence = await store.readJson(
          batchResultsRoundPath(
            categoryJob.jobId,
            categoryHead.executionId,
            'updateEntityCacheAggregate',
            0,
            2,
          ),
          1_000_000,
        );
        assert.deepEqual(
          categoryEvidence.success,
          [],
          'the category diff reports no stamped removal',
        );
        assert.equal(categoryEvidence.baselineFingerprint, categoryFingerprint);
        const categoryApply = await adminRow(
          'SELECT baseline_fingerprint FROM cc.user_schema_sync_applies WHERE job_id=$1',
          [categoryJob.jobId],
        );
        assert.equal(
          categoryApply?.baseline_fingerprint,
          categoryFingerprint,
          'the apply accepted the live SQL fingerprint',
        );
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  await finish();
  if (failures.length > 0)
    throw new Error(`Directory sync checks failed: ${failures.join(' | ')}`);
  return [...results, ...failures];
}
