import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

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
    `SELECT org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at
      FROM cc.org_units WHERE customer_id=$1`,
    [customer],
  );
  const savedHierarchy = await adminRow(
    'SELECT * FROM cc.org_unit_hierarchy WHERE customer_id=$1',
    [customer],
  );
  const savedDeviceSync = await adminRow(
    'SELECT * FROM cc.device_sync_state WHERE customer_id=$1',
    [customer],
  );
  const savedUserSync = await adminRow(
    'SELECT * FROM cc.user_sync_state WHERE customer_id=$1',
    [customer],
  );

  async function restoreTree() {
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    for (const row of savedUnits)
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,
          parent_org_unit_id,name,observed_at) VALUES($1,$2,$3,$4,$5,$6)`,
        [
          customer,
          row.org_unit_id,
          row.org_unit_path,
          row.parent_org_unit_id,
          row.name,
          row.observed_at,
        ],
      );
    if (savedHierarchy)
      await admin(
        `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,
          failure,failed_at) VALUES($1,$2,$3,$4,$5,$6)`,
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

  async function clean() {
    for (const jobId of createdJobs.splice(0)) {
      const executions = `SELECT execution_id FROM cc.job_executions WHERE job_id=$1`;
      await admin(
        `DELETE FROM cc.job_execution_batches WHERE execution_id IN (${executions})`,
        [jobId],
      );
      await admin(
        `DELETE FROM cc.job_execution_steps WHERE execution_id IN (${executions})`,
        [jobId],
      );
      await admin('DELETE FROM cc.job_executions WHERE job_id=$1', [jobId]);
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]);
    }
    await restoreTree();
    await restoreSyncState('device_sync_state', savedDeviceSync);
    await restoreSyncState('user_sync_state', savedUserSync);
    if (principals.length > 0)
      await admin(
        'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[])',
        [principals],
      );
  }

  async function finish() {
    await clean();
    await admin(
      'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await admin(
      'DELETE FROM cc.access_assignments WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await admin(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await admin(
      'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
      [principals.splice(0)],
    );
    await admin(
      'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
      [collections.splice(0)],
    );
    await admin('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
      roles.splice(0),
    ]);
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

  await check(
    'D1: the orgUnitSync row admits platform-users:manage and devices:read in the four cases',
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
        start_permissions: ['platform-users:manage', 'devices:read'],
        cancel_permission: 'jobs:manage',
        coverage_action: null,
        coverage_any_actions: ['platform-users:manage', 'devices:read'],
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
      await grant(reader, 'devices:read', {
        kind: 'district',
        customerId: customer,
      });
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
        'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1',
        ['org-units-refreshed'],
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
        'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1',
        ['org-units-refreshed'],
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
      await grant(reader, 'devices:read', {
        kind: 'district',
        customerId: customer,
      });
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

  await finish();
  if (failures.length > 0)
    throw new Error(`Directory sync checks failed: ${failures.join(' | ')}`);
  return [...results, ...failures];
}
