import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * OU access S3-B2: each job records the OrgUnit paths that it reaches (design sections 3.6, 3.8,
 * and 3.14; choices SC8, SC9, SC15, SC16, and SC18).
 *
 * The fixture uses the planning baseline units and people. It covers every rewrite entry point
 * (`cc.publish_org_units`, `cc.apply_org_unit_sync`, and `cc.refresh_org_units`), the lock order
 * under two sessions, the run path growth of `cc.finish_job_execution_batch`, and the owner-only
 * helper grant. Every row the suite adds is deleted and every row it changes is restored.
 */
export async function qualifyJobPaths({
  runtime,
  migrator,
  connect,
  close,
  issuer = 'https://s3b2.example.test',
}) {
  const results = [];
  const failures = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRows = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const jobs = [];
  const correlations = [];
  let seededConnection = false;
  let seededCredential = null;
  let seededRequester = null;

  const principal = async (displayName, { enabled = true } = {}) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s3b2-${randomUUID()}@example.org`, displayName, enabled],
    );
    principals.push(id);
    return id;
  };

  let customer = (
    await adminRow('SELECT customer_id FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  if (!customer) {
    customer = 'C0s3b2fixture';
    seededRequester = await principal('fixture requester');
    seededCredential = randomUUID();
    await admin(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,6001,$2,NULL,$3,$4)',
      [seededCredential, customer, '123456', 'admin@example.org'],
    );
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,6001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        customer,
        seededCredential,
        JSON.stringify({
          customerId: customer,
          primaryDomain: 'example.org',
          domains: [
            {
              name: 'example.org',
              primary: true,
              verified: true,
              aliases: [],
            },
          ],
        }),
        seededRequester,
      ],
    );
    seededConnection = true;
  }
  const connectionRow = await adminRow(
    'SELECT generation,active FROM cc.google_connection WHERE customer_id=$1',
    [customer],
  );
  const generation = connectionRow.generation;
  const wasActive = connectionRow.active;
  if (!wasActive)
    await admin(
      'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
      [customer],
    );

  // Snapshot all existing rows that a publish of this customer can change.
  const savedUnits = (
    await adminRow(
      "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
      [customer],
    )
  ).rows;
  const savedHierarchy = (
    await adminRow(
      "SELECT COALESCE(jsonb_agg(to_jsonb(h)),'[]'::jsonb) AS rows FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1",
      [customer],
    )
  ).rows;
  const existingCollections = (
    await adminRow(
      "SELECT COALESCE(array_agg(collection_id),'{}'::uuid[]) AS ids FROM cc.org_unit_collections WHERE customer_id=$1",
      [customer],
    )
  ).ids;
  const savedCollectionEntries = existingCollections.length
    ? (
        await adminRow(
          "SELECT COALESCE(jsonb_agg(to_jsonb(e)),'[]'::jsonb) AS rows FROM cc.org_unit_collection_entries e WHERE e.collection_id=ANY($1::uuid[])",
          [existingCollections],
        )
      ).rows
    : [];
  const savedJobs = await admin(
    'SELECT job_id,target_org_unit_paths FROM cc.jobs WHERE customer_id=$1',
    [customer],
  );
  const savedScopePaths = await admin(
    'SELECT principal_id,action,org_unit_path,assignment_id FROM cc.access_scope_paths',
  );
  const savedScopePrincipals = [
    ...new Set(savedScopePaths.map((row) => row.principal_id)),
  ];

  const platformAdmin = await principal('platform administrator');
  for (const action of [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:export',
    'devices:status',
    'devices:commands',
    'jobs:read',
    'jobs:manage',
    'users:read',
    'users:write',
    'platform-users:manage',
  ])
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,\'{"kind":"platform"}\'::jsonb)',
      [platformAdmin, action],
    );
  const adminVersion = (
    await adminRow(
      'SELECT permission_version FROM cc.application_principals WHERE id=$1',
      [platformAdmin],
    )
  ).permission_version;

  const ROOT = 's3b2-root';
  const DISTRICT = 's3b2-district';
  const SCHOOLS = 's3b2-schools';
  const SMITH = 's3b2-smith';
  const S_STUDENTS = 's3b2-sstudents';
  const S_STAFF = 's3b2-sstaff';
  const JONES = 's3b2-jones';
  const J_STUDENTS = 's3b2-jstudents';

  const treeOf = (options = {}) => {
    const smith =
      options.smith === undefined ? '/Schools/Smith' : options.smith;
    const jones =
      options.jones === undefined ? '/Schools/Jones' : options.jones;
    const rows = [
      {
        orgUnitId: ROOT,
        name: options.rootName ?? 'example.org',
        orgUnitPath: '/',
        parentOrgUnitId: null,
      },
      {
        orgUnitId: DISTRICT,
        name: 'District Office',
        orgUnitPath: options.district ?? '/District Office',
        parentOrgUnitId: ROOT,
      },
      {
        orgUnitId: SCHOOLS,
        name: 'Schools',
        orgUnitPath: '/Schools',
        parentOrgUnitId: ROOT,
      },
    ];
    if (smith !== null) {
      rows.push({
        orgUnitId: SMITH,
        name: options.smithName ?? 'Smith',
        orgUnitPath: smith,
        parentOrgUnitId: options.smithParent ?? SCHOOLS,
      });
      if (options.smithChildren !== false) {
        rows.push({
          orgUnitId: S_STUDENTS,
          name: 'Students',
          orgUnitPath: options.smithStudents ?? `${smith}/Students`,
          parentOrgUnitId: SMITH,
        });
        rows.push({
          orgUnitId: S_STAFF,
          name: 'Staff',
          orgUnitPath: options.smithStaff ?? `${smith}/Staff`,
          parentOrgUnitId: SMITH,
        });
      }
    }
    if (jones !== null) {
      rows.push({
        orgUnitId: JONES,
        name: options.jonesName ?? 'Jones',
        orgUnitPath: jones,
        parentOrgUnitId: options.jonesParent ?? SCHOOLS,
      });
      if (options.jonesChildren !== false)
        rows.push({
          orgUnitId: J_STUDENTS,
          name: 'Jones Students',
          orgUnitPath: options.jonesStudents ?? `${jones}/Students`,
          parentOrgUnitId: JONES,
        });
    }
    return [...rows, ...(options.extra ?? [])];
  };

  const publish = async (
    units,
    requester = platformAdmin,
    session = migrator,
  ) => {
    const answer = await session.query(
      'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
      [customer, generation, JSON.stringify(units), requester],
    );
    return answer.rows[0].result;
  };

  const createJob = async (paths, options = {}) => {
    const jobId = randomUUID();
    const correlation = randomUUID();
    correlations.push(correlation);
    const type = options.type ?? 'deviceUpdate';
    const action =
      options.action ?? (type === 'deviceUpdate' ? 'annotated-location' : null);
    const answer = await adminRow(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        platformAdmin,
        adminVersion,
        customer,
        jobId,
        type,
        'job_execution',
        Math.max(1, paths === null ? 1 : paths.length),
        paths,
        correlation,
        null,
        action,
      ],
    );
    jobs.push(jobId);
    if (options.status)
      await admin('UPDATE cc.jobs SET status=$1 WHERE job_id=$2', [
        options.status,
        jobId,
      ]);
    if (options.deleted)
      await admin(
        'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE job_id=$1',
        [jobId, platformAdmin],
      );
    return { jobId, correlation, ...answer.result };
  };

  const startDate = (
    await adminRow(
      "SELECT ((clock_timestamp() AT TIME ZONE 'America/New_York')::date + 1)::text AS date",
    )
  ).date;

  const scheduleJob = (job, session = migrator, correlation = randomUUID()) => {
    correlations.push(correlation);
    return session.query(
      'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        platformAdmin,
        adminVersion,
        customer,
        job.displayId,
        correlation,
        'daily',
        null,
        null,
        null,
        null,
        null,
        '09:30',
        'America/New_York',
        startDate,
        null,
      ],
    );
  };

  const jobPaths = async (jobId) =>
    (
      await adminRow(
        'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
        [jobId],
      )
    ).target_org_unit_paths;

  const jobSnapshot = async (jobId) => {
    const row = await adminRow(
      `SELECT revision,changed_at,config_path,display_id,target_org_unit_paths,
        (SELECT count(*)::int FROM cc.job_publications p WHERE p.job_id=j.job_id) AS publications
       FROM cc.jobs j WHERE j.job_id=$1`,
      [jobId],
    );
    const config = row.config_path
      ? (
          await adminRow(
            'SELECT to_jsonb(x) AS row FROM cc.jobs x WHERE x.job_id=$1',
            [jobId],
          )
        ).row
      : null;
    return { ...row, id: config?.job_id };
  };

  const insertExecution = async (jobId, options = {}) => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,run_subject)
       VALUES($1,$2,1,$3,$4,$5,$6)`,
      [
        executionId,
        jobId,
        options.trigger ?? 'start',
        `s3b2-${executionId}`,
        `${jobId}/${executionId}`,
        platformAdmin,
      ],
    );
    return executionId;
  };

  const addBatch = async (executionId, options = {}) => {
    const step = options.step ?? 'execute';
    const batch = options.batch ?? 0;
    const batchCount = options.batchCount ?? 1;
    const batchesDone = options.batchesDone ?? 0;
    await admin(
      `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,batch_count,batches_done)
       VALUES($1,$2,0,'running',$3,$4)`,
      [executionId, step, batchCount, batchesDone],
    );
    for (let index = 0; index < batchCount; index += 1) {
      const status =
        index === batch ? (options.status ?? 'running') : 'pending';
      const attempt = status === 'running' ? (options.attempt ?? 1) : null;
      await admin(
        `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,item_count,started_at)
         VALUES($1,$2,$3,$4,$5::integer,1,CASE WHEN $5::integer IS NOT NULL THEN clock_timestamp() END)`,
        [executionId, step, index, status, attempt],
      );
    }
  };

  const finishBatch = (executionId, options = {}, session = migrator) =>
    session.query(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',
      [
        customer,
        executionId,
        options.step ?? 'execute',
        options.batch ?? 0,
        options.attempt ?? 1,
        options.status ?? 'succeeded',
        options.success ?? 1,
        options.failure ?? 0,
        options.skipped ?? 0,
        options.paths ?? null,
      ],
    );

  const pidOf = async (session) =>
    (await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

  const settle = (promise) =>
    promise.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );

  const waitRowBlocked = async (waiterPid, holderPid) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const blocked = (
        await adminRow(
          'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
          [waiterPid, holderPid],
        )
      ).blocked;
      if (blocked) return;
      await sleep(25);
    }
    throw new Error('the waiting statement did not block on the holder');
  };

  const waitGlobalLock = async (waiterPid, holderPid) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const blocked = (
        await adminRow(
          `SELECT EXISTS(
            SELECT 1 FROM pg_locks waiting
            JOIN pg_locks held ON held.locktype='advisory' AND held.granted
              AND held.classid=waiting.classid AND held.objid=waiting.objid
              AND held.objsubid=waiting.objsubid
            WHERE waiting.pid=$1 AND waiting.locktype='advisory' AND NOT waiting.granted
              AND held.pid=$2) AS blocked`,
          [waiterPid, holderPid],
        )
      ).blocked;
      if (blocked) return;
      await sleep(25);
    }
    throw new Error('the waiting statement did not block on the access lock');
  };

  const openSession = () => connect('cc-migrator', 'cc-app');

  // The fixture starts from the planning baseline tree.
  await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
  for (const unit of treeOf())
    await admin(
      'INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name) VALUES($1,$2,$3,$4,$5)',
      [
        customer,
        unit.orgUnitId,
        unit.orgUnitPath,
        unit.parentOrgUnitId,
        unit.name,
      ],
    );
  await publish(treeOf());

  const techLee = await principal('tech.lee@example.org');
  const techRole = randomUUID();
  roles.push(techRole);
  await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
    techRole,
    `S3B2 technician ${randomUUID().slice(0, 8)}`,
  ]);
  for (const action of ['devices:read', 'jobs:read'])
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
      [techRole, action],
    );
  const smithCollection = randomUUID();
  collections.push(smithCollection);
  await admin(
    'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
    [smithCollection, customer, `S3B2 Smith ${randomUUID().slice(0, 8)}`],
  );
  await admin(
    `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
     VALUES($1,$2,true,'/Schools/Smith')`,
    [smithCollection, SMITH],
  );
  const techAssignment = randomUUID();
  assignments.push(techAssignment);
  await admin(
    'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
    [techAssignment, techLee, techRole, smithCollection],
  );
  await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[techLee]]);

  try {
    await check(
      'S3B2-1: a publish renames the stored paths of finished, running, saved, and soft-deleted jobs, updates the scope of tech.lee, and writes no revision or publication',
      async () => {
        await publish(treeOf());
        const saved = await createJob(['/Schools/Jones/Students']);
        await scheduleJob(saved);
        const cases = [
          {
            name: 'finished',
            job: await createJob(
              ['/Schools/Smith/Students', '/Schools/Jones', '/District Office'],
              { status: 'completed' },
            ),
            expected: [
              '/Schools/Smith Elementary/Students',
              '/Schools/Smith Elementary/Jones',
              '/District Office',
            ],
          },
          {
            name: 'running',
            job: await createJob(['/Schools/Smith/Staff'], {
              status: 'running',
            }),
            expected: ['/Schools/Smith Elementary/Staff'],
          },
          {
            name: 'saved',
            job: saved,
            expected: ['/Schools/Smith Elementary/Jones/Students'],
          },
          {
            name: 'soft-deleted',
            job: await createJob(['/Schools/Smith'], { deleted: true }),
            expected: ['/Schools/Smith Elementary'],
          },
          {
            name: 'null',
            job: await createJob(null),
            expected: null,
          },
          {
            name: 'path of no live unit',
            job: await createJob(['/No Live Unit/Path']),
            expected: ['/No Live Unit/Path'],
          },
        ];
        const before = new Map();
        for (const item of cases)
          before.set(item.name, await jobSnapshot(item.job.jobId));

        await publish(
          treeOf({
            smith: '/Schools/Smith Elementary',
            smithName: 'Smith Elementary',
            jones: '/Schools/Smith Elementary/Jones',
            jonesParent: SMITH,
            jonesStudents: '/Schools/Smith Elementary/Jones/Students',
            extra: [],
          }),
        );

        for (const item of cases) {
          assert.deepEqual(
            await jobPaths(item.job.jobId),
            item.expected,
            `${item.name} job paths after the rename`,
          );
          const after = await jobSnapshot(item.job.jobId);
          assert.equal(after.revision, before.get(item.name).revision);
          assert.equal(
            after.changed_at.getTime(),
            before.get(item.name).changed_at.getTime(),
          );
          assert.equal(after.publications, before.get(item.name).publications);
          assert.equal(after.config_path, before.get(item.name).config_path);
          assert.equal(after.display_id, before.get(item.name).display_id);
        }

        const scopePaths = (
          await admin(
            "SELECT org_unit_path FROM cc.access_scope_paths WHERE principal_id=$1 AND action='devices:read'",
            [techLee],
          )
        ).map((row) => row.org_unit_path);
        for (const path of [
          '/Schools/Smith Elementary',
          '/Schools/Smith Elementary/Students',
          '/Schools/Smith Elementary/Staff',
          '/Schools/Smith Elementary/Jones',
        ])
          assert.ok(scopePaths.includes(path), `tech.lee scope has ${path}`);
        for (const path of [
          '/Schools/Smith Elementary/Students',
          '/Schools/Smith Elementary/Jones',
        ])
          assert.ok(
            scopePaths.includes(path),
            `the rewritten Smith path ${path} is in tech.lee scope rows`,
          );
      },
    );

    await check(
      'S3B2-2: a swap and a chain update every stored list in one pass',
      async () => {
        await publish(treeOf());
        const swapA = await createJob(['/Schools/Smith', '/District Office']);
        const swapB = await createJob(['/Schools/Jones/Students']);
        await publish(
          treeOf({
            smith: '/Schools/Jones',
            smithStudents: '/Schools/Jones/Students',
            smithStaff: '/Schools/Jones/Staff',
            jones: '/Schools/Smith',
            jonesStudents: '/Schools/Smith/Students',
          }),
        );
        assert.deepEqual(await jobPaths(swapA.jobId), [
          '/Schools/Jones',
          '/District Office',
        ]);
        assert.deepEqual(await jobPaths(swapB.jobId), [
          '/Schools/Smith/Students',
        ]);

        await publish(treeOf());
        const chain = await createJob(['/Schools/Smith', '/Schools/Jones']);
        // One unit takes the old path of the other: Jones moves to /Schools/Jones/High
        // and Smith takes /Schools/Jones. A single pass maps the old Jones path once.
        await publish(
          treeOf({
            smith: '/Schools/Jones',
            smithStudents: '/Schools/Jones/Students',
            smithStaff: '/Schools/Jones/Staff',
            jones: '/Schools/Jones/High',
            jonesStudents: '/Schools/Jones/High/Students',
          }),
        );
        assert.deepEqual(await jobPaths(chain.jobId), [
          '/Schools/Jones',
          '/Schools/Jones/High',
        ]);
      },
    );

    await check(
      'S3B2-3: a removed unit NULLs a list, also when a new unit takes its path, and a letter-case change maps the path',
      async () => {
        await publish(treeOf());
        const removed = await createJob([
          '/Schools/Smith/Students',
          '/District Office',
        ]);
        const kept = await createJob(['/District Office']);
        await publish(
          treeOf({
            smith: null,
            extra: [
              {
                orgUnitId: 's3b2-newsmith',
                name: 'New Smith',
                orgUnitPath: '/Schools/Smith',
                parentOrgUnitId: SCHOOLS,
              },
              {
                orgUnitId: 's3b2-newstudents',
                name: 'New Students',
                orgUnitPath: '/Schools/Smith/Students',
                parentOrgUnitId: 's3b2-newsmith',
              },
            ],
          }),
        );
        assert.equal(await jobPaths(removed.jobId), null);
        assert.deepEqual(await jobPaths(kept.jobId), ['/District Office']);

        const afterRemoval = await createJob(['/Schools/Smith']);
        await publish(
          treeOf({
            smith: null,
            extra: [
              {
                orgUnitId: 's3b2-newsmith',
                name: 'New Smith Academy',
                orgUnitPath: '/Schools/Smith Academy',
                parentOrgUnitId: SCHOOLS,
              },
              {
                orgUnitId: 's3b2-newstudents',
                name: 'New Students',
                orgUnitPath: '/Schools/Smith Academy/Students',
                parentOrgUnitId: 's3b2-newsmith',
              },
            ],
          }),
        );
        assert.deepEqual(await jobPaths(afterRemoval.jobId), [
          '/Schools/Smith Academy',
        ]);
        assert.equal(await jobPaths(removed.jobId), null);

        await publish(treeOf());
        const caseJob = await createJob(['/Schools/Smith']);
        await publish(treeOf({ smith: '/Schools/smith' }));
        assert.deepEqual(await jobPaths(caseJob.jobId), ['/Schools/smith']);

        // A removed unit whose path a new unit takes in a LATER publish: the old list stays
        // NULL, while a job confirmed for the new unit maps with it.
        await publish(treeOf());
        const removedEarlier = await createJob(['/Schools/Jones/Students']);
        await publish(treeOf({ jones: null }));
        assert.equal(await jobPaths(removedEarlier.jobId), null);
        const laterJones = [
          {
            orgUnitId: 's3b2-later-jones',
            name: 'Later Jones',
            orgUnitPath: '/Schools/Jones',
            parentOrgUnitId: SCHOOLS,
          },
          {
            orgUnitId: 's3b2-later-jones-students',
            name: 'Later Jones Students',
            orgUnitPath: '/Schools/Jones/Students',
            parentOrgUnitId: 's3b2-later-jones',
          },
        ];
        await publish(treeOf({ jones: null, extra: laterJones }));
        assert.equal(await jobPaths(removedEarlier.jobId), null);
        const freshJob = await createJob(['/Schools/Jones']);
        await publish(
          treeOf({
            jones: null,
            extra: [
              {
                ...laterJones[0],
                name: 'Later Jones Academy',
                orgUnitPath: '/Schools/Jones Academy',
              },
              {
                ...laterJones[1],
                name: 'Later Jones Academy Students',
                orgUnitPath: '/Schools/Jones Academy/Students',
              },
            ],
          }),
        );
        assert.equal(await jobPaths(removedEarlier.jobId), null);
        assert.deepEqual(await jobPaths(freshJob.jobId), [
          '/Schools/Jones Academy',
        ]);
      },
    );

    await check(
      'S3B2-4: name-only and unchanged publishes touch nothing, and apply_org_unit_sync and refresh_org_units both rewrite paths',
      async () => {
        await publish(treeOf());
        // "A job of another list": a job whose list holds a different live unit path.
        const needle = await createJob(['/Schools/Smith/Students']);
        const nullJob = await createJob(null);
        const noUnit = await createJob(['/No Live Unit/Path']);
        const otherList = await createJob(['/District Office']);
        const before = await jobSnapshot(needle.jobId);
        const beforeNull = await jobSnapshot(nullJob.jobId);
        const beforeNoUnit = await jobSnapshot(noUnit.jobId);
        const beforeOther = await jobSnapshot(otherList.jobId);

        await publish(treeOf({ smithName: 'Smith Renamed Only' }));
        await publish(treeOf());
        assert.deepEqual(await jobPaths(needle.jobId), [
          '/Schools/Smith/Students',
        ]);
        assert.deepEqual(await jobPaths(nullJob.jobId), null);
        assert.deepEqual(await jobPaths(noUnit.jobId), ['/No Live Unit/Path']);
        assert.deepEqual(await jobPaths(otherList.jobId), ['/District Office']);
        for (const [jobId, snapshot] of [
          [needle.jobId, before],
          [nullJob.jobId, beforeNull],
          [noUnit.jobId, beforeNoUnit],
          [otherList.jobId, beforeOther],
        ]) {
          const after = await jobSnapshot(jobId);
          assert.equal(after.revision, snapshot.revision);
          assert.equal(
            after.changed_at.getTime(),
            snapshot.changed_at.getTime(),
          );
          assert.equal(after.publications, snapshot.publications);
        }

        // refresh_org_units.
        const refreshCorrelation = randomUUID();
        correlations.push(refreshCorrelation);
        const refreshed = await adminRow(
          'SELECT cc.refresh_org_units($1,$2,$3,$4,$5::jsonb,NULL,$6) AS result',
          [
            platformAdmin,
            adminVersion,
            customer,
            generation,
            JSON.stringify(treeOf({ smith: '/Schools/Refreshed Smith' })),
            refreshCorrelation,
          ],
        );
        assert.equal(refreshed.result.revision > 0, true);
        assert.deepEqual(await jobPaths(needle.jobId), [
          '/Schools/Refreshed Smith/Students',
        ]);
        assert.deepEqual(await jobPaths(nullJob.jobId), null);
        assert.deepEqual(await jobPaths(noUnit.jobId), ['/No Live Unit/Path']);
        assert.deepEqual(await jobPaths(otherList.jobId), ['/District Office']);
        const afterRefresh = await jobSnapshot(needle.jobId);
        assert.equal(afterRefresh.revision, before.revision);
        assert.equal(afterRefresh.publications, before.publications);
        const afterRefreshOther = await jobSnapshot(otherList.jobId);
        assert.equal(afterRefreshOther.revision, beforeOther.revision);
        assert.equal(
          afterRefreshOther.changed_at.getTime(),
          beforeOther.changed_at.getTime(),
        );
        assert.equal(afterRefreshOther.publications, beforeOther.publications);

        // apply_org_unit_sync.
        await publish(treeOf());
        const applyJob = await createJob(['/Schools/Smith'], {
          type: 'orgUnitSync',
        });
        const readAt = (
          await adminRow(
            "SELECT (clock_timestamp() + interval '2 minutes')::text AS at",
          )
        ).at;
        const fingerprint = (
          await adminRow(
            'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
            [customer],
          )
        ).fingerprint;
        const applied = await adminRow(
          'SELECT cc.apply_org_unit_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
          [
            customer,
            applyJob.jobId,
            JSON.stringify(treeOf({ smith: '/Schools/Applied Smith' })),
            readAt,
            fingerprint,
          ],
        );
        assert.equal(applied.result.applied, true);
        assert.equal(applied.result.pathChanged, true);
        assert.deepEqual(await jobPaths(applyJob.jobId), [
          '/Schools/Applied Smith',
        ]);
        assert.deepEqual(await jobPaths(needle.jobId), [
          '/Schools/Applied Smith/Students',
        ]);
        assert.deepEqual(await jobPaths(otherList.jobId), ['/District Office']);
      },
    );

    await check(
      'S3B2-5: cancel, schedule create, and batch finish serialize with a publish in both directions without a deadlock',
      async () => {
        await publish(treeOf());
        // A cancel holds the job row while a publish renames the path.
        {
          const job = await createJob(['/Schools/Smith']);
          const executionId = await insertExecution(job.jobId);
          const holder = await openSession();
          const waiter = await openSession();
          let pending = null;
          try {
            const cancelCorrelation = randomUUID();
            correlations.push(cancelCorrelation);
            await holder.query('BEGIN');
            await holder.query(
              'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
              [job.jobId],
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const holderPid = await pidOf(holder);
            pending = settle(
              waiter.query(
                'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
                [
                  customer,
                  generation,
                  JSON.stringify(treeOf({ smith: '/Schools/Smith Cancel' })),
                  platformAdmin,
                ],
              ),
            );
            await waitRowBlocked(waiterPid, holderPid);
            const cancelled = await holder.query(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [
                platformAdmin,
                adminVersion,
                customer,
                job.displayId,
                cancelCorrelation,
              ],
            );
            assert.equal(cancelled.rows[0].result.outcome, 'requested');
            await holder.query('COMMIT');
            const settled = await pending;
            pending = null;
            if (settled.error) throw settled.error;
            const answer = settled.value;
            await waiter.query('COMMIT');
            assert.equal(answer.rows[0].result.revision > 0, true);
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Cancel',
            ]);
            const execution = await adminRow(
              'SELECT cancel_requested_at FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            );
            assert.ok(execution.cancel_requested_at);
          } finally {
            await pending?.catch(() => undefined);
            await close(holder).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // The reverse: a publish holds the job row while a cancel waits.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const executionId = await insertExecution(job.jobId);
          const publisher = await openSession();
          const waiter = await openSession();
          try {
            const cancelCorrelation = randomUUID();
            correlations.push(cancelCorrelation);
            await publisher.query('BEGIN');
            await publisher.query(
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [
                customer,
                generation,
                JSON.stringify(
                  treeOf({ smith: '/Schools/Smith Reverse Cancel' }),
                ),
                platformAdmin,
              ],
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const publisherPid = await pidOf(publisher);
            const pending = waiter.query(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [
                platformAdmin,
                adminVersion,
                customer,
                job.displayId,
                cancelCorrelation,
              ],
            );
            await waitRowBlocked(waiterPid, publisherPid);
            await publisher.query('COMMIT');
            const answer = await pending;
            await waiter.query('COMMIT');
            assert.equal(answer.rows[0].result.outcome, 'requested');
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Reverse Cancel',
            ]);
            assert.ok(
              (
                await adminRow(
                  'SELECT cancel_requested_at FROM cc.job_executions WHERE execution_id=$1',
                  [executionId],
                )
              ).cancel_requested_at,
            );
          } finally {
            await close(publisher).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // A schedule create holds the job row while a publish renames the path.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const holder = await openSession();
          const waiter = await openSession();
          let pending = null;
          try {
            await holder.query('BEGIN');
            await holder.query(
              'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
              [job.jobId],
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const holderPid = await pidOf(holder);
            pending = settle(
              waiter.query(
                'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
                [
                  customer,
                  generation,
                  JSON.stringify(treeOf({ smith: '/Schools/Smith Scheduled' })),
                  platformAdmin,
                ],
              ),
            );
            await waitRowBlocked(waiterPid, holderPid);
            await scheduleJob(job, holder);
            await holder.query('COMMIT');
            const settled = await pending;
            pending = null;
            if (settled.error) throw settled.error;
            await waiter.query('COMMIT');
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Scheduled',
            ]);
            assert.equal(
              (
                await adminRow(
                  'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1 AND deleted_at IS NULL',
                  [job.jobId],
                )
              ).count,
              1,
            );
          } finally {
            await pending?.catch(() => undefined);
            await close(holder).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // The reverse schedule create.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const publisher = await openSession();
          const waiter = await openSession();
          try {
            await publisher.query('BEGIN');
            await publisher.query(
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [
                customer,
                generation,
                JSON.stringify(
                  treeOf({ smith: '/Schools/Smith Reverse Schedule' }),
                ),
                platformAdmin,
              ],
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const publisherPid = await pidOf(publisher);
            const pending = scheduleJob(job, waiter);
            await waitRowBlocked(waiterPid, publisherPid);
            await publisher.query('COMMIT');
            const answer = await pending;
            await waiter.query('COMMIT');
            assert.ok(answer.rows[0].result.schedule);
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Reverse Schedule',
            ]);
          } finally {
            await close(publisher).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // A batch finish adds a path while holding the job row, then a publish maps both paths.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const executionId = await insertExecution(job.jobId);
          await addBatch(executionId);
          const holder = await openSession();
          const waiter = await openSession();
          try {
            await holder.query('BEGIN');
            await finishBatch(
              executionId,
              { paths: ['/Schools/Smith/Students'] },
              holder,
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const holderPid = await pidOf(holder);
            const pending = waiter.query(
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [
                customer,
                generation,
                JSON.stringify(treeOf({ smith: '/Schools/Smith Finished' })),
                platformAdmin,
              ],
            );
            await waitRowBlocked(waiterPid, holderPid);
            await holder.query('COMMIT');
            await pending;
            await waiter.query('COMMIT');
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Finished',
              '/Schools/Smith Finished/Students',
            ]);
            assert.equal(
              (
                await adminRow(
                  'SELECT status FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
                  [executionId, 'execute'],
                )
              ).status,
              'succeeded',
            );
          } finally {
            await close(holder).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // The reverse batch finish: the publish commits first, and the added path stays.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const executionId = await insertExecution(job.jobId);
          await addBatch(executionId);
          const publisher = await openSession();
          const waiter = await openSession();
          try {
            await publisher.query('BEGIN');
            await publisher.query(
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [
                customer,
                generation,
                JSON.stringify(
                  treeOf({ smith: '/Schools/Smith Reverse Finished' }),
                ),
                platformAdmin,
              ],
            );
            await waiter.query('BEGIN');
            const waiterPid = await pidOf(waiter);
            const publisherPid = await pidOf(publisher);
            const pending = finishBatch(
              executionId,
              { paths: ['/Schools/Jones'] },
              waiter,
            );
            await waitRowBlocked(waiterPid, publisherPid);
            await publisher.query('COMMIT');
            await pending;
            await waiter.query('COMMIT');
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Reverse Finished',
              '/Schools/Jones',
            ]);
          } finally {
            await close(publisher).catch(() => undefined);
            await close(waiter).catch(() => undefined);
          }
        }
        // The publish, apply, and refresh functions take the job locks before the connection row.
        for (const kind of ['publish', 'apply', 'refresh']) {
          await publish(treeOf());
          const changed = await createJob(['/Schools/Smith']);
          const renamedPath = `/Schools/Smith Locked ${kind}`;
          const renamedUnits = treeOf({ smith: renamedPath });
          const syncJob =
            kind === 'apply'
              ? await createJob(null, { type: 'orgUnitSync' })
              : null;
          const holder = await openSession();
          const worker = await openSession();
          let pending = null;
          try {
            await holder.query('BEGIN');
            await holder.query(
              'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
              [changed.jobId],
            );
            await worker.query('BEGIN');
            const workerPid = await pidOf(worker);
            const holderPid = await pidOf(holder);
            if (kind === 'publish') {
              pending = settle(
                worker.query(
                  'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
                  [
                    customer,
                    generation,
                    JSON.stringify(renamedUnits),
                    platformAdmin,
                  ],
                ),
              );
            } else if (kind === 'apply') {
              const readAt = (
                await adminRow(
                  "SELECT (clock_timestamp() + interval '2 minutes')::text AS at",
                )
              ).at;
              const fingerprint = (
                await adminRow(
                  'SELECT cc.org_unit_tree_fingerprint($1) AS fingerprint',
                  [customer],
                )
              ).fingerprint;
              pending = settle(
                worker.query(
                  'SELECT cc.apply_org_unit_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
                  [
                    customer,
                    syncJob.jobId,
                    JSON.stringify(renamedUnits),
                    readAt,
                    fingerprint,
                  ],
                ),
              );
            } else {
              const refreshCorrelation = randomUUID();
              correlations.push(refreshCorrelation);
              pending = settle(
                worker.query(
                  'SELECT cc.refresh_org_units($1,$2,$3,$4,$5::jsonb,NULL,$6) AS result',
                  [
                    platformAdmin,
                    adminVersion,
                    customer,
                    generation,
                    JSON.stringify(renamedUnits),
                    refreshCorrelation,
                  ],
                ),
              );
            }
            await waitRowBlocked(workerPid, holderPid);
            // The job lock comes before the connection lock, so this statement returns at once.
            await holder.query(
              'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
            );
            await holder.query('COMMIT');
            const settled = await pending;
            pending = null;
            if (settled.error) throw settled.error;
            await worker.query('COMMIT');
            assert.deepEqual(await jobPaths(changed.jobId), [renamedPath]);
          } finally {
            await pending?.catch(() => undefined);
            await close(holder).catch(() => undefined);
            await close(worker).catch(() => undefined);
          }
        }
        // An access save beside a publish also commits.
        await publish(treeOf());
        {
          const job = await createJob(['/Schools/Smith']);
          const saver = await openSession();
          const publisher = await openSession();
          const accessCorrelation = randomUUID();
          correlations.push(accessCorrelation);
          const roleName = `S3B2 save role ${randomUUID().slice(0, 8)}`;
          try {
            await saver.query('BEGIN');
            const role = await saver.query(
              'SELECT cc.create_access_role($1,$2,$3,$4,$5) AS result',
              [
                platformAdmin,
                adminVersion,
                roleName,
                ['devices:read'],
                accessCorrelation,
              ],
            );
            roles.push(role.rows[0].result.role.roleId);
            await publisher.query('BEGIN');
            const publisherPid = await pidOf(publisher);
            const saverPid = await pidOf(saver);
            const pending = publisher.query(
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [
                customer,
                generation,
                JSON.stringify(treeOf({ smith: '/Schools/Smith Save' })),
                platformAdmin,
              ],
            );
            await waitGlobalLock(publisherPid, saverPid);
            await saver.query('COMMIT');
            await pending;
            await publisher.query('COMMIT');
            assert.deepEqual(await jobPaths(job.jobId), [
              '/Schools/Smith Save',
            ]);
            assert.equal(
              (
                await adminRow(
                  'SELECT count(*)::int AS count FROM cc.access_roles WHERE name=$1 AND deleted_at IS NULL',
                  [roleName],
                )
              ).count,
              1,
            );
            assert.equal(
              (
                await adminRow(
                  'SELECT count(*)::int AS count FROM cc.access_definition_changes WHERE correlation_id=$1',
                  [accessCorrelation],
                )
              ).count,
              1,
            );
          } finally {
            await close(saver).catch(() => undefined);
            await close(publisher).catch(() => undefined);
          }
        }
      },
    );

    await check(
      'S3B2-6: a scheduled run writes no job row and grows paths at each finish; a NULL list stays NULL; a skipped item adds nothing; a removed device adds its last path',
      async () => {
        await publish(treeOf());
        const job = await createJob(['/Schools/Smith']);
        await scheduleJob(job);
        const executionId = await insertExecution(job.jobId, {
          trigger: 'schedule',
        });
        await addBatch(executionId, { batchCount: 2 });
        const before = (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.jobs WHERE customer_id=$1',
            [customer],
          )
        ).count;
        // A whole-domain creator reaches a moved device: the finish adds the destination.
        const claimed = await adminRow(
          'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
          [customer, executionId, 'execute', 0, 1],
        );
        assert.equal(claimed.result.outcome, 'running');
        await finishBatch(executionId, {
          batch: 0,
          paths: ['/Schools/Smith', '/Schools/Jones'],
        });
        assert.deepEqual(await jobPaths(job.jobId), [
          '/Schools/Smith',
          '/Schools/Jones',
        ]);
        // The second finish repeats an old path and adds a new path once; a skipped item adds nothing.
        const claimed2 = await adminRow(
          'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
          [customer, executionId, 'execute', 1, 1],
        );
        assert.equal(claimed2.result.outcome, 'running');
        await finishBatch(executionId, {
          batch: 1,
          status: 'failed',
          success: 0,
          failure: 1,
          skipped: 1,
          paths: ['/Schools/Jones', '/Schools/New'],
        });
        assert.deepEqual(await jobPaths(job.jobId), [
          '/Schools/Smith',
          '/Schools/Jones',
          '/Schools/New',
        ]);
        const after = (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.jobs WHERE customer_id=$1',
            [customer],
          )
        ).count;
        assert.equal(after, before, 'the scheduled run writes no job row');

        const nullJob = await createJob(null);
        const nullExec = await insertExecution(nullJob.jobId, {
          trigger: 'schedule',
        });
        await addBatch(nullExec);
        await finishBatch(nullExec, { paths: ['/Schools/Jones'] });
        assert.equal(await jobPaths(nullJob.jobId), null);

        // The last stored path of a removed device is the path the run adds.
        const removedDeviceId = `s3b2-removed-${randomUUID().slice(0, 8)}`;
        await admin(
          `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync,removed_at)
           VALUES($1,$2,$3,'/Schools/Jones/Students',clock_timestamp(),clock_timestamp())`,
          [customer, removedDeviceId, `SN-${removedDeviceId}`],
        );
        const removedJob = await createJob(['/Schools/Smith']);
        const removedExec = await insertExecution(removedJob.jobId, {
          trigger: 'schedule',
        });
        await addBatch(removedExec);
        const current = await runtimeRows(
          'SELECT current_path FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
          [
            customer,
            removedExec,
            JSON.stringify([
              {
                id: removedDeviceId,
                entity: 'device',
                actions: ['devices:read'],
              },
            ]),
          ],
        );
        assert.equal(current[0].current_path, '/Schools/Jones/Students');
        await finishBatch(removedExec, {
          paths: [current[0].current_path],
        });
        assert.deepEqual(await jobPaths(removedJob.jobId), [
          '/Schools/Smith',
          '/Schools/Jones/Students',
        ]);
        await admin(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, removedDeviceId],
        );
      },
    );

    await check(
      'S3B2-7: the new helper executes only as its owner and PUBLIC holds no grant',
      async () => {
        await assert.rejects(
          runtime.query('SELECT cc.lock_org_unit_job_paths($1,$2::jsonb)', [
            customer,
            '[]',
          ]),
          (error) =>
            error.code === '42501' && /permission denied/.test(error.message),
        );
        const row = await adminRow(
          `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
             FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
             WHERE p.oid=to_regprocedure('cc.lock_org_unit_job_paths(text,jsonb)')`,
        );
        assert.equal(row.public_grant, false);
      },
    );
  } finally {
    const restore = async (label, body) => {
      try {
        await body();
      } catch (error) {
        failures.push(`cleanup ${label}: ${error.message}`);
      }
    };
    await restore('jobs', async () => {
      for (const jobId of jobs.splice(0))
        await clearJobs(admin, 'job_id=$1', [jobId]);
    });
    await restore('access rows', () =>
      clearAccessRows(admin, {
        principals,
        roles,
        collections,
        assignments,
      }),
    );
    await restore('grants', () =>
      admin(
        'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
        [principals],
      ),
    );
    await restore('existing job paths', async () => {
      for (const row of savedJobs)
        await admin(
          'UPDATE cc.jobs SET target_org_unit_paths=$2::text[] WHERE job_id=$1',
          [row.job_id, row.target_org_unit_paths],
        );
    });
    await restore('org units', async () => {
      await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
      if (savedUnits.length)
        await admin(
          'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
          [JSON.stringify(savedUnits)],
        );
    });
    await restore('hierarchy', async () => {
      await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
        customer,
      ]);
      if (savedHierarchy.length)
        await admin(
          'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_hierarchy,$1::jsonb)',
          [JSON.stringify(savedHierarchy)],
        );
    });
    await restore('collection entries', async () => {
      if (existingCollections.length === 0) return;
      await admin(
        'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
        [existingCollections],
      );
      if (savedCollectionEntries.length)
        await admin(
          'INSERT INTO cc.org_unit_collection_entries SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_collection_entries,$1::jsonb)',
          [JSON.stringify(savedCollectionEntries)],
        );
    });
    await restore('scope paths', async () => {
      if (savedScopePrincipals.length === 0) return;
      await admin(
        'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
        [savedScopePrincipals],
      );
      if (savedScopePaths.length)
        await admin(
          `INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id)
           SELECT principal_id,action,org_unit_path,assignment_id
           FROM jsonb_populate_recordset(NULL::cc.access_scope_paths,$1::jsonb)`,
          [JSON.stringify(savedScopePaths)],
        );
    });
    await restore('connection active', () =>
      admin('UPDATE cc.google_connection SET active=$2 WHERE customer_id=$1', [
        customer,
        wasActive,
      ]),
    );
    if (seededConnection) {
      await restore('connection', () =>
        admin('DELETE FROM cc.google_connection WHERE customer_id=$1', [
          customer,
        ]),
      );
      await restore('credential', () =>
        admin('DELETE FROM cc.google_credentials WHERE id=$1', [
          seededCredential,
        ]),
      );
    }
    await restore('principals', () =>
      admin(
        `DELETE FROM cc.application_principals p
          WHERE p.id=ANY($1::uuid[])
            AND NOT EXISTS(SELECT 1 FROM cc.security_events e WHERE e.actor_id=p.id)
            AND NOT EXISTS(SELECT 1 FROM cc.access_definition_changes d WHERE d.actor_id=p.id)`,
        [principals],
      ),
    );
  }
  if (failures.length) throw new Error(`job paths: ${failures.join(' | ')}`);
  return results;
}
