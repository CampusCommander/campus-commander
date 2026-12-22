import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * OU access S2-B5: the write gate, the write access reads, and the run admission without its
 * path fence (design sections 3.2, 3.7, 3.12 step 1, and 3.15 row 3.2). The people and OrgUnits
 * follow baseline section 8. The suite calls every new function as `cc-app` except
 * `cc.write_capable`, which stays owner-only, and sets every fixture row as `cc-migrator`.
 */
export async function qualifyWriteScope({ runtime, migrator, second, issuer }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection LIMIT 1')
  ).rows[0];
  assert.ok(connection, 'The write scope suite needs a Google connection.');
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const principals = [];
  const jobs = [];
  const devices = [];
  const accessIds = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
  const value = (text, values = []) =>
    runtimeRow(text, values).then((row) => row?.result);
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
  const rejects = async (promise, expected = {}) => {
    try {
      await promise;
    } catch (error) {
      if (expected.code && error.code !== expected.code)
        throw new Error(
          `error ${error.code} instead of ${expected.code}: ${error.message}`,
        );
      if (expected.detail && error.detail !== expected.detail)
        throw new Error(
          `detail ${error.detail} instead of ${expected.detail}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };

  const savedUnits = await adminRow(
    "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
    [customer],
  );
  const savedHierarchy =
    (
      await adminRow(
        'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
        [customer],
      )
    )?.row ?? null;

  const district = (customerId = customer) => ({
    kind: 'district',
    customerId,
  });
  const platform = { kind: 'platform' };
  const makePrincipal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s2b5-${label}-${randomUUID()}`, `S2B5 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const grant = async (principalId, actions, scope = platform) => {
    for (const action of actions)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [principalId, action, JSON.stringify(scope)],
      );
  };
  const makeRole = async (name, actions) => {
    const id = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    accessIds.roles.push(id);
    for (const action of actions)
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const makeCollection = async (name, entries) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    accessIds.collections.push(id);
    for (const [unitId, includeDescendants] of entries)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, unitId, includeDescendants, customer],
      );
    return id;
  };
  const assign = async (principalId, roleId, collectionId = null) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    accessIds.assignments.push(id);
    return id;
  };
  const recompute = (ids) =>
    admin('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const stateOf = async (principalId) =>
    adminRow(
      'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
      [principalId],
    );
  const coverageOf = async (principalId, action) => {
    const state = await stateOf(principalId);
    return (
      await adminRow('SELECT cc.asset_coverage($1,$2,$3) AS coverage', [
        principalId,
        state.permission_version,
        action,
      ])
    ).coverage;
  };
  const writeCapable = async (actor, action, customerId = customer) =>
    (
      await adminRow('SELECT cc.write_capable($1,$2,$3) AS allowed', [
        actor,
        customerId,
        action,
      ])
    ).allowed;

  const makeDevice = async (id, path) => {
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
       VALUES($1,$2,$3,$4,clock_timestamp())
       ON CONFLICT(customer_id,device_id) DO UPDATE SET org_unit_path=EXCLUDED.org_unit_path,
         last_entity_sync=clock_timestamp()`,
      [customer, id, `SN-${id}`, path],
    );
    devices.push(id);
    return id;
  };
  let display = 810000 + Math.floor(Math.random() * 80000);
  const makeJob = async ({
    type = 'deviceUpdate',
    kind = 'device-update',
    entity = 'device',
    action = null,
    requestedBy,
    targetPaths = null,
    targetCount = 1,
    status = 'accepted',
  }) => {
    const jobId = randomUUID();
    display += 1;
    const prefix =
      type === 'deviceImportValidate'
        ? 'IMP'
        : type === 'deviceImportApply'
          ? 'CHG'
          : [
                'deviceSync',
                'deviceFullSync',
                'userSync',
                'userFullSync',
              ].includes(type)
            ? 'REF'
            : kind === 'device-command'
              ? 'CMD'
              : kind === 'device-status'
                ? 'STS'
                : 'UPD';
    const displayId = `${prefix}-${display}`;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,correlation_id,target_count,target_org_unit_paths,type,workflow,
        config_path,action)
       VALUES($1,$2,$3,$4,CASE WHEN $4 IN ('device-import','device-export') THEN 'rows'
         WHEN $9::int IS NULL THEN 'all-devices' ELSE 'devices' END,$5,
        $6,$7,1,$8,$9,$10,$11,'job_execution',$12,$13)`,
      [
        jobId,
        displayId,
        customer,
        kind,
        entity,
        status,
        requestedBy,
        randomUUID(),
        targetCount,
        targetPaths,
        type,
        `${jobId}/jobConfig.json`,
        action,
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId };
  };
  const makeExecution = async (
    jobId,
    { runSubject = null, trigger = 'start' } = {},
  ) => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
        folder_path,run_subject)
       VALUES($1,$2,1,$3,$4,$5,$6)`,
      [
        executionId,
        jobId,
        trigger,
        `s2b5-${executionId}`,
        `${jobId}/${executionId}`,
        runSubject,
      ],
    );
    return executionId;
  };
  const beginExecution = (
    jobId,
    trigger,
    steps = ['updateApiData'],
    kestra = `s2b5-${randomUUID()}`,
  ) =>
    value('SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      trigger,
      kestra,
      steps,
    ]);
  const screen = (executionId, items) =>
    runtime
      .query(
        'SELECT item_id,current_path,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
        [customer, executionId, JSON.stringify(items)],
      )
      .then((answer) => answer.rows);
  const createJob = (
    actor,
    version,
    jobId,
    type,
    targetCount,
    targetPaths,
    action,
  ) => {
    jobs.push(jobId);
    return value(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor,
        version,
        customer,
        jobId,
        type,
        'job_execution',
        targetCount,
        targetPaths,
        randomUUID(),
        null,
        action,
      ],
    );
  };

  try {
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    await admin(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name)
       VALUES
         ($1,'03ph8a2z1root','/',NULL,'example.org'),
         ($1,'03ph8a2z1district','/District Office','03ph8a2z1root','District Office'),
         ($1,'03ph8a2z1schools','/Schools','03ph8a2z1root','Schools'),
         ($1,'03ph8a2z1smith','/Schools/Smith','03ph8a2z1schools','Smith'),
         ($1,'03ph8a2z1students','/Schools/Smith/Students','03ph8a2z1smith','Students'),
         ($1,'03ph8a2z1staff','/Schools/Smith/Staff','03ph8a2z1smith','Staff'),
         ($1,'03ph8a2z1jones','/Schools/Jones','03ph8a2z1schools','Jones'),
         ($1,'03ph8a2z1jstudents','/Schools/Jones/Students','03ph8a2z1jones','Jones Students')`,
      [customer],
    );

    // Baseline section 8 people.
    const buildingTech = await makeRole('Building Technician', [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'users:read',
    ]);
    const techLead = await makeRole('Tech Lead', [
      'devices:read',
      'users:read',
      'jobs:read',
    ]);
    const smith = await makeCollection('Smith Elementary', [
      ['03ph8a2z1smith', true],
    ]);
    const north = await makeCollection('North Cluster', [
      ['03ph8a2z1smith', true],
      ['03ph8a2z1jones', true],
    ]);
    const techLee = await makePrincipal('tech.lee@example.org');
    const leadDiaz = await makePrincipal('lead.diaz@example.org');
    await assign(techLee, buildingTech, smith);
    await assign(leadDiaz, techLead, north);
    await recompute([techLee, leadDiaz]);
    const techLeeState = await stateOf(techLee);
    const leadState = await stateOf(leadDiaz);

    const writeActions = [
      'devices:write',
      'devices:commands',
      'devices:wipe',
      'devices:status',
      'devices:deprovision',
    ];
    const allWriteRole = await makeRole('S2B5 Full Device Write', [
      'devices:read',
      'devices:bulk-actions',
      ...writeActions,
    ]);
    const fullSmith = await makePrincipal('full-smith');
    await assign(fullSmith, allWriteRole, smith);
    await recompute([fullSmith]);

    const bulkOnlyRole = await makeRole('S2B5 Bulk Only', [
      'devices:bulk-actions',
    ]);
    const bulkOnly = await makePrincipal('bulk-only');
    await assign(bulkOnly, bulkOnlyRole, smith);
    const actionOnlyRole = await makeRole('S2B5 Action Only', writeActions);
    const actionOnly = await makePrincipal('action-only');
    await assign(actionOnly, actionOnlyRole, smith);
    const neither = await makePrincipal('neither');
    const disabled = await makePrincipal('disabled', { enabled: false });
    await assign(disabled, allWriteRole, smith);
    await recompute([bulkOnly, actionOnly, disabled]);

    const rootCollection = await makeCollection('S2B5 Root', [
      ['03ph8a2z1root', true],
    ]);
    const rootActor = await makePrincipal('root');
    await assign(rootActor, allWriteRole, rootCollection);
    await recompute([rootActor]);

    const superAdminRole = (
      await adminRow(
        "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
      )
    ).role_id;
    const superAdmin = await makePrincipal('asset-super-admin');
    await assign(superAdmin, superAdminRole, null);
    await recompute([superAdmin]);

    const districtActor = await makePrincipal('district');
    await grant(
      districtActor,
      ['devices:bulk-actions', ...writeActions],
      district(),
    );
    const platformActor = await makePrincipal('platform');
    await grant(
      platformActor,
      ['devices:bulk-actions', ...writeActions],
      platform,
    );
    const otherCustomer = 'C9999999';
    const otherActor = await makePrincipal('other-customer');
    await grant(
      otherActor,
      ['devices:bulk-actions', ...writeActions],
      district(otherCustomer),
    );

    const allActions = (
      await admin('SELECT action FROM cc.asset_actions ORDER BY action')
    ).map((row) => row.action);
    const allCoverageRole = await makeRole(
      'S2B5 All Asset Actions',
      allActions,
    );
    const allCoverage = await makePrincipal('all-coverage');
    await assign(allCoverage, allCoverageRole, smith);
    await recompute([allCoverage]);

    await check(
      'S2B5 each replaced function keeps one signature with its released grants',
      async () => {
        const expected = [
          ['write_capable', 'cc.write_capable(uuid,text,text)', true],
          ['device_writer', 'cc.device_writer(uuid,integer)', false],
          [
            'device_write_credential',
            'cc.device_write_credential(uuid,integer,text,integer)',
            false,
          ],
          [
            'begin_job_execution',
            'cc.begin_job_execution(text,uuid,text,text,text[])',
            false,
          ],
        ];
        for (const [name, signature, ownerOnly] of expected) {
          assert.equal(
            (
              await adminRow(
                `SELECT count(*)::int AS count FROM pg_proc p
                   JOIN pg_namespace n ON n.oid=p.pronamespace
                  WHERE n.nspname='cc' AND p.proname=$1`,
                [name],
              )
            ).count,
            1,
            `${name} keeps one overload.`,
          );
          const row = await adminRow(
            `SELECT p.prosecdef AS definer, p.proconfig AS config,
                    pg_get_userbyid(p.proowner) AS owner,
                    COALESCE(bool_or(a.grantee=0),false) AS public_grant,
                    COALESCE(bool_or(a.grantee=(SELECT oid FROM pg_roles WHERE rolname='cc-app')),false) AS app_grant,
                    COALESCE(bool_or(a.grantee=(SELECT oid FROM pg_roles WHERE rolname='cc-kestra')),false) AS kestra_grant
               FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
              WHERE p.oid=to_regprocedure($1)
              GROUP BY p.oid`,
            [signature],
          );
          assert.equal(row.definer, true, `${signature} is SECURITY DEFINER.`);
          assert.ok(
            (row.config ?? []).includes('search_path=pg_catalog, cc') ||
              (row.config ?? []).includes('search_path=pg_catalog,cc'),
            `${signature} fixes its search path: ${JSON.stringify(row.config)}`,
          );
          assert.equal(
            row.public_grant,
            false,
            `${signature} keeps no PUBLIC grant.`,
          );
          assert.equal(
            row.app_grant,
            !ownerOnly,
            `${signature} ${ownerOnly ? 'stays owner only' : 'grants cc-app'}.`,
          );
          assert.equal(
            row.kestra_grant,
            false,
            `${signature} refuses cc-kestra.`,
          );
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS allowed',
                [row.owner, signature, 'EXECUTE'],
              )
            ).allowed,
            true,
            `${signature} stays executable by its owner ${row.owner}.`,
          );
        }
      },
    );

    await check(
      'S2B5 write_capable needs both coverages for each of the seven actions',
      async () => {
        const cases = [
          ['annotated-location', 'devices:write'],
          ['reboot', 'devices:commands'],
          ['wipe-users', 'devices:wipe'],
          ['powerwash', 'devices:wipe'],
          ['disable', 'devices:status'],
          ['reenable', 'devices:status'],
          ['deprovision', 'devices:deprovision'],
        ];
        for (const [action] of cases)
          assert.equal(
            await writeCapable(fullSmith, action),
            true,
            `both coverages admit ${action}`,
          );
        assert.equal(await writeCapable(fullSmith, 'unknown-action'), false);
        assert.equal(await writeCapable(fullSmith, null), false);
        assert.equal(await writeCapable(null, 'annotated-location'), false);
        assert.equal(
          await writeCapable(fullSmith, 'annotated-location', null),
          false,
        );
        assert.equal(
          await writeCapable(randomUUID(), 'annotated-location'),
          false,
        );
        for (const [action, permission] of cases) {
          assert.equal(
            await coverageOf(fullSmith, 'devices:bulk-actions'),
            'scoped',
          );
          assert.equal(await coverageOf(fullSmith, permission), 'scoped');
          assert.equal(
            await writeCapable(bulkOnly, action),
            false,
            `bulk alone refuses ${action}`,
          );
          assert.equal(
            await writeCapable(actionOnly, action),
            false,
            `action alone refuses ${action}`,
          );
          assert.equal(
            await writeCapable(neither, action),
            false,
            `neither refuses ${action}`,
          );
          assert.equal(
            await writeCapable(disabled, action),
            false,
            `disabled refuses ${action}`,
          );
        }
        // The Building Technician role names no Device Wipe and no Deprovision.
        for (const action of [
          'annotated-location',
          'reboot',
          'disable',
          'reenable',
        ])
          assert.equal(
            await writeCapable(techLee, action),
            true,
            `tech.lee admits ${action}`,
          );
        for (const action of ['wipe-users', 'powerwash', 'deprovision'])
          assert.equal(
            await writeCapable(techLee, action),
            false,
            `tech.lee refuses ${action}`,
          );
      },
    );

    await check(
      'S2B5 write_capable admits a root collection, Asset Super Admin, district and platform grants',
      async () => {
        const actions = [
          'annotated-location',
          'reboot',
          'wipe-users',
          'powerwash',
          'disable',
          'reenable',
          'deprovision',
        ];
        for (const action of actions) {
          for (const [label, actor] of [
            ['root collection', rootActor],
            ['Asset Super Admin', superAdmin],
            ['district grant', districtActor],
            ['platform grant', platformActor],
          ])
            assert.equal(
              await writeCapable(actor, action),
              true,
              `${label} admits ${action}`,
            );
          assert.equal(
            await writeCapable(otherActor, action),
            false,
            `another customer refuses ${action}`,
          );
          assert.equal(
            await writeCapable(otherActor, action, otherCustomer),
            false,
            `a p_customer that is not the connection customer refuses ${action}`,
          );
          assert.equal(
            await writeCapable(platformActor, action, otherCustomer),
            false,
            `the connection fence refuses another p_customer for ${action}`,
          );
        }
      },
    );

    await check(
      'S2B5 device_writer and device_write_credential accept scoped coverage and refuse missing coverage, disabled, and old versions',
      async () => {
        const writer = await runtimeRow(
          'SELECT x.customer_id,x.generation FROM cc.device_writer($1,$2) x',
          [techLee, techLeeState.permission_version],
        );
        assert.equal(writer.customer_id, customer);
        assert.equal(writer.generation, generation);
        const credentialCall = (
          actor,
          version,
          expectedCustomer = customer,
          expectedGeneration = generation,
        ) =>
          value('SELECT cc.device_write_credential($1,$2,$3,$4) AS result', [
            actor,
            version,
            expectedCustomer,
            expectedGeneration,
          ]);
        const credential = await credentialCall(
          techLee,
          techLeeState.permission_version,
        );
        assert.equal(credential.customerId, customer);
        assert.equal(credential.generation, generation);
        assert.equal(credential.credentialId, connection.credential_id);

        const readOnlyRole = await makeRole('S2B5 Read Only', ['devices:read']);
        const readOnly = await makePrincipal('read-only');
        await assign(readOnly, readOnlyRole, smith);
        await recompute([readOnly]);
        const readOnlyState = await stateOf(readOnly);
        await rejects(
          runtime.query('SELECT cc.device_writer($1,$2)', [
            readOnly,
            readOnlyState.permission_version,
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.device_write_credential($1,$2,$3,$4)', [
            readOnly,
            readOnlyState.permission_version,
            customer,
            generation,
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.device_writer($1,$2)', [
            disabled,
            (await stateOf(disabled)).permission_version,
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.device_write_credential($1,$2,$3,$4)', [
            disabled,
            (await stateOf(disabled)).permission_version,
            customer,
            generation,
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.device_writer($1,$2)', [
            techLee,
            techLeeState.permission_version + 1,
          ]),
          { code: '42501' },
        );
        await rejects(
          runtime.query('SELECT cc.device_write_credential($1,$2,$3,$4)', [
            techLee,
            techLeeState.permission_version + 1,
            customer,
            generation,
          ]),
          { code: '42501' },
        );
        // The person check precedes the generation check.
        await rejects(
          runtime.query('SELECT cc.device_write_credential($1,$2,$3,$4)', [
            readOnly,
            readOnlyState.permission_version,
            customer,
            generation + 1,
          ]),
          { code: '42501' },
        );
        // A scoped person with only one of the five write actions still passes the route gate.
        const commandOnlyRole = await makeRole('S2B5 Command Only', [
          'devices:commands',
        ]);
        const commandOnly = await makePrincipal('command-only');
        await assign(commandOnly, commandOnlyRole, smith);
        await recompute([commandOnly]);
        const commandState = await stateOf(commandOnly);
        const commandWriter = await runtimeRow(
          'SELECT x.customer_id,x.generation FROM cc.device_writer($1,$2) x',
          [commandOnly, commandState.permission_version],
        );
        assert.equal(commandWriter.customer_id, customer);
        const commandCredential = await credentialCall(
          commandOnly,
          commandState.permission_version,
        );
        assert.equal(commandCredential.customerId, customer);
      },
    );

    await check(
      'S2B5 bulk in one collection and write in another passes the gate and excludes the item',
      async () => {
        const splitRoleReadBulk = await makeRole('S2B5 Split Read Bulk', [
          'devices:read',
          'devices:bulk-actions',
        ]);
        const splitRoleWrite = await makeRole('S2B5 Split Write', writeActions);
        const jones = await makeCollection('S2B5 Jones Only', [
          ['03ph8a2z1jones', true],
        ]);
        const splitWriter = await makePrincipal('split-writer');
        await assign(splitWriter, splitRoleReadBulk, smith);
        await assign(splitWriter, splitRoleWrite, jones);
        await recompute([splitWriter]);
        assert.equal(
          await writeCapable(splitWriter, 'annotated-location'),
          true,
        );
        assert.equal(await writeCapable(splitWriter, 'reboot'), true);
        const device = await makeDevice(
          's2b5-split-device',
          '/Schools/Smith/Students',
        );
        const job = await makeJob({
          type: 'deviceUpdate',
          action: 'annotated-location',
          requestedBy: splitWriter,
          targetPaths: ['/Schools/Smith/Students'],
        });
        const execution = await makeExecution(job.jobId, {
          runSubject: splitWriter,
        });
        const rows = await screen(execution, [
          {
            id: device,
            entity: 'device',
            actions: ['devices:bulk-actions', 'devices:write'],
            path: '/Schools/Smith/Students',
          },
          {
            id: device,
            entity: 'device',
            actions: ['devices:bulk-actions', 'devices:commands'],
            path: '/Schools/Smith/Students',
          },
        ]);
        assert.deepEqual(
          rows.map((row) => [row.item_id, row.outside]),
          [
            [device, true],
            [device, true],
          ],
        );
      },
    );

    await check(
      'S2B5 a start with one path outside opens and the screen marks only that item outside',
      async () => {
        const inside = await makeDevice(
          's2b5-inside',
          '/Schools/Smith/Students',
        );
        const outside = await makeDevice(
          's2b5-outside',
          '/Schools/Jones/Students',
        );
        const job = await makeJob({
          type: 'deviceUpdate',
          action: 'annotated-location',
          requestedBy: techLee,
          targetPaths: ['/Schools/Smith/Students', '/Schools/Jones/Students'],
          targetCount: 2,
        });
        const answer = await beginExecution(job.jobId, 'start');
        assert.equal(answer.failure, undefined, JSON.stringify(answer));
        const execution = await adminRow(
          'SELECT execution_id,status,failure,run_subject,trigger FROM cc.job_executions WHERE execution_id=$1',
          [answer.executionId],
        );
        assert.deepEqual(execution, {
          execution_id: answer.executionId,
          status: 'queued',
          failure: null,
          run_subject: techLee,
          trigger: 'start',
        });
        const rows = await screen(answer.executionId, [
          {
            id: inside,
            entity: 'device',
            actions: ['devices:bulk-actions', 'devices:write'],
            path: '/Schools/Smith/Students',
          },
          {
            id: outside,
            entity: 'device',
            actions: ['devices:bulk-actions', 'devices:write'],
            path: '/Schools/Jones/Students',
          },
        ]);
        assert.deepEqual(
          rows.map((row) => [row.item_id, row.outside]),
          [
            [inside, false],
            [outside, true],
          ],
        );
      },
    );

    await check(
      'S2B5 the coverage_any_actions branch also drops its path fence',
      async () => {
        const job = await makeJob({
          type: 'orgUnitSync',
          kind: 'inventory-refresh',
          entity: 'device',
          requestedBy: techLee,
          targetPaths: ['/Schools/Jones/Students'],
        });
        const answer = await beginExecution(job.jobId, 'start', [
          'listFromApi',
        ]);
        assert.equal(answer.failure, undefined, JSON.stringify(answer));
        const row = await adminRow(
          'SELECT status,failure FROM cc.job_executions WHERE execution_id=$1',
          [answer.executionId],
        );
        assert.deepEqual(row, { status: 'queued', failure: null });
      },
    );

    await check(
      'S2B5 a disabled requester or a missing action gets permission-changed and no admitted run',
      async () => {
        const disabledJob = await makeJob({
          requestedBy: disabled,
          action: 'annotated-location',
          targetPaths: ['/Schools/Smith/Students'],
        });
        const disabledAnswer = await beginExecution(disabledJob.jobId, 'start');
        assert.equal(disabledAnswer.failure, 'permission-changed');
        assert.equal(
          (
            await adminRow(
              'SELECT status,failure FROM cc.job_executions WHERE execution_id=$1',
              [disabledAnswer.executionId],
            )
          ).failure,
          'permission-changed',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1 AND failure IS NULL',
              [disabledJob.jobId],
            )
          ).count,
          0,
        );

        const noActionRole = await makeRole('S2B5 No Action', [
          'devices:read',
          'devices:bulk-actions',
        ]);
        const noAction = await makePrincipal('no-action');
        await assign(noAction, noActionRole, smith);
        await recompute([noAction]);
        const noActionJob = await makeJob({
          requestedBy: noAction,
          action: 'annotated-location',
          targetPaths: ['/Schools/Smith/Students'],
        });
        const noActionAnswer = await beginExecution(noActionJob.jobId, 'start');
        assert.equal(noActionAnswer.failure, 'permission-changed');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1 AND failure IS NULL',
              [noActionJob.jobId],
            )
          ).count,
          0,
        );

        // A district grant of bulk and write gives `cc.write_capable` both of its coverages.
        // The direct grants do not include devices:read, so the coverage_action branch refuses it.
        const noRead = await makePrincipal('no-read');
        await grant(
          noRead,
          ['devices:bulk-actions', 'devices:write'],
          district(),
        );
        await recompute([noRead]);
        assert.equal(await writeCapable(noRead, 'annotated-location'), true);
        const noReadJob = await makeJob({
          requestedBy: noRead,
          action: 'annotated-location',
          targetPaths: ['/Schools/Smith/Students'],
        });
        const noReadAnswer = await beginExecution(noReadJob.jobId, 'start');
        assert.equal(noReadAnswer.failure, 'permission-changed');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1 AND failure IS NULL',
              [noReadJob.jobId],
            )
          ).count,
          0,
        );

        // `coverage_any_actions`: noRead has neither `devices:read` nor `platform-users:manage`.
        const noReadSyncJob = await makeJob({
          type: 'orgUnitSync',
          kind: 'inventory-refresh',
          entity: 'device',
          requestedBy: noRead,
          targetPaths: ['/Schools/Smith/Students'],
        });
        const noReadSyncAnswer = await beginExecution(
          noReadSyncJob.jobId,
          'start',
          ['listFromApi'],
        );
        assert.equal(noReadSyncAnswer.failure, 'permission-changed');

        // `coverage_all_actions`: the export coverage passes, while Device Read is missing.
        const noReadExport = await makePrincipal('no-read-export');
        await grant(
          noReadExport,
          ['devices:bulk-actions', 'devices:export'],
          district(),
        );
        await recompute([noReadExport]);
        const noReadExportJob = await makeJob({
          type: 'deviceExport',
          kind: 'device-export',
          entity: 'device',
          requestedBy: noReadExport,
          targetCount: 1,
          targetPaths: ['/Schools/Smith/Students'],
        });
        const noReadExportAnswer = await beginExecution(
          noReadExportJob.jobId,
          'start',
          ['buildExport'],
        );
        assert.equal(noReadExportAnswer.failure, 'permission-changed');
      },
    );

    await check(
      'S2B5 an access save during write_capable gives a refusal or an error, never old access',
      async () => {
        const raceRole = await makeRole('S2B5 Race Role', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const raceActor = await makePrincipal('race');
        await assign(raceActor, raceRole, smith);
        await recompute([raceActor]);
        assert.equal(await writeCapable(raceActor, 'annotated-location'), true);
        const adminActor = await makePrincipal('access-admin');
        await grant(adminActor, ['platform-users:manage'], platform);
        await second.query('BEGIN');
        let pending;
        try {
          await second.query(
            'LOCK TABLE cc.access_scope_paths IN ACCESS EXCLUSIVE MODE',
          );
          pending = adminRow('SELECT cc.write_capable($1,$2,$3) AS allowed', [
            raceActor,
            customer,
            'annotated-location',
          ])
            .then((row) => ({ allowed: row.allowed }))
            .catch((error) => ({ error }));
          await new Promise((resolve) => setTimeout(resolve, 100));
          await second.query(
            'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6::text[],$7) AS result',
            [
              adminActor,
              1,
              raceRole,
              1,
              'S2B5 Race Role',
              ['devices:read', 'devices:bulk-actions'],
              randomUUID(),
            ],
          );
          await second.query('COMMIT');
          const answer = await pending;
          assert.ok(
            answer.allowed === false ||
              (answer.error && answer.error.code === '42501'),
            `write_capable answered ${JSON.stringify(answer.allowed)} or ${answer.error?.code}: ${answer.error?.message}`,
          );
        } catch (error) {
          await second.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        assert.equal(
          await writeCapable(raceActor, 'annotated-location'),
          false,
        );
      },
    );

    await check(
      'S2B5 a requested device or user sync starts with narrowed read coverage',
      async () => {
        const deviceJobId = randomUUID();
        const deviceCreated = await createJob(
          techLee,
          techLeeState.permission_version,
          deviceJobId,
          'deviceSync',
          1,
          ['/Schools/Smith/Students'],
          null,
        );
        assert.equal(deviceCreated.displayId.startsWith('REF-'), true);
        const deviceRun = await beginExecution(deviceJobId, 'start', [
          'updateApiData',
        ]);
        assert.equal(deviceRun.failure, undefined, JSON.stringify(deviceRun));
        const userJobId = randomUUID();
        const userCreated = await createJob(
          leadDiaz,
          leadState.permission_version,
          userJobId,
          'userSync',
          1,
          ['/Schools/Smith/Students'],
          null,
        );
        assert.equal(userCreated.displayId.startsWith('REF-'), true);
        const userRun = await beginExecution(userJobId, 'start', [
          'updateApiData',
        ]);
        assert.equal(userRun.failure, undefined, JSON.stringify(userRun));
      },
    );

    await check(
      'S2B5 import jobs and plans, user jobs and schedules keep their grant tests in SQL',
      async () => {
        const allState = await stateOf(allCoverage);
        const version = allState.permission_version;
        for (const type of [
          'deviceImportValidate',
          'userAttributeUpdate',
          'userSchemaChange',
        ])
          await rejects(
            createJob(
              allCoverage,
              version,
              randomUUID(),
              type,
              null,
              null,
              null,
            ),
            { code: '22023', detail: 'permission-changed' },
          );

        const applyJob = await makeJob({
          type: 'deviceImportApply',
          kind: 'device-import-apply',
          requestedBy: allCoverage,
          targetCount: null,
          targetPaths: null,
        });
        const beginImport = await beginExecution(applyJob.jobId, 'start', [
          'executeImport',
        ]);
        assert.equal(beginImport.failure, 'permission-changed');

        const validateJob = await makeJob({
          type: 'deviceImportValidate',
          kind: 'device-import',
          requestedBy: allCoverage,
          targetCount: null,
          targetPaths: null,
          status: 'completed',
        });
        const planId = randomUUID();
        const plan = await value(
          'SELECT cc.lock_import_plan($1,$2,$3,$4,$5,$6,$7) AS result',
          [allCoverage, version, customer, validateJob.jobId, planId, 1, []],
        );
        assert.equal(plan.outcome, 'forbidden');
        const applied = await value(
          'SELECT cc.execute_import_plan($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            allCoverage,
            version,
            customer,
            validateJob.jobId,
            planId,
            1,
            [],
            randomUUID(),
          ],
        );
        assert.equal(applied.outcome, 'forbidden');
        const cancelled = await value(
          'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
          [allCoverage, version, customer, validateJob.jobId, planId, 1],
        );
        assert.equal(cancelled.outcome, 'forbidden');

        const userJob = await makeJob({
          type: 'userAttributeUpdate',
          kind: 'user-attribute-update',
          entity: 'user',
          requestedBy: allCoverage,
          targetCount: null,
          targetPaths: null,
        });
        await rejects(
          value(
            'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
            [
              allCoverage,
              version,
              customer,
              userJob.displayId,
              randomUUID(),
              'daily',
              null,
              null,
              null,
              null,
              null,
              '09:30',
              'America/New_York',
              '2026-12-01',
              null,
            ],
          ),
          { code: '22023', detail: 'forbidden' },
        );
        const userRun = await beginExecution(userJob.jobId, 'start', [
          'updateApiData',
        ]);
        assert.equal(userRun.failure, 'permission-changed');
      },
    );

    await check(
      'S2B5 cancel accepts the requester and refuses a job of another person',
      async () => {
        const ownJob = await makeJob({
          type: 'deviceUpdate',
          action: 'annotated-location',
          requestedBy: allCoverage,
          targetPaths: ['/Schools/Smith/Students'],
        });
        await makeExecution(ownJob.jobId, { runSubject: allCoverage });
        const allValue = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [allCoverage, 1, customer, ownJob.displayId, randomUUID()],
        );
        assert.equal(allValue.outcome, 'requested');
        const otherJob = await makeJob({
          type: 'deviceUpdate',
          action: 'annotated-location',
          requestedBy: leadDiaz,
          targetPaths: ['/Schools/Smith/Students'],
        });
        await makeExecution(otherJob.jobId, { runSubject: leadDiaz });
        await rejects(
          runtime.query(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5)',
            [allCoverage, 1, customer, otherJob.displayId, randomUUID()],
          ),
          { detail: 'job-not-found' },
        );
      },
    );
  } finally {
    await admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      wasActive,
    ]).catch(() => undefined);
    for (const jobId of jobs.splice(0))
      await clearJobs(migrator, 'job_id=$1', [jobId]).catch(() => undefined);
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    for (const id of devices.splice(0))
      await admin(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [customer, id],
      ).catch(() => undefined);
    for (const id of principals.splice(0)) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin(
        `DELETE FROM cc.application_principals p WHERE p.id=$1 AND NOT EXISTS (
           SELECT 1 FROM cc.security_events e WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [id],
      ).catch(() => undefined);
    }
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    if (savedUnits.rows.length)
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(savedUnits.rows)],
      ).catch(() => undefined);
    if (savedHierarchy)
      await admin(
        'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_record(NULL::cc.org_unit_hierarchy,$1::jsonb)',
        [JSON.stringify(savedHierarchy)],
      ).catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`Write scope checks failed: ${failures.join(' | ')}`);
  return results;
}
