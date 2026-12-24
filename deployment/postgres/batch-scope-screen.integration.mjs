import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * OU access S2-B1: the per-item scope screen `cc.screen_job_batch_scope` of design section 3.6,
 * the skipped counts, and the run paths (section 3.8, choices SC1, SC2, SC6, SC11, SC15, SC18,
 * SC21, and the eng-lead ruling of 2026-12-21).
 *
 * The fixture uses the people and OrgUnits of planning baseline section 8: `tech.lee@example.org`
 * (Building Technician with Smith Elementary), `lead.diaz@example.org` (Tech Lead with North
 * Cluster), the six OrgUnits, and a device and a user across the units, including a removed row
 * of each. Extra principals cover the
 * disabled subject, a subject without coverage, the bulk/write collection pair, the schema
 * holder, and a whole-domain holder. Every check states its fixture, the item, and the expected
 * answer. The suite deletes every row it adds and restores the OrgUnit rows it replaces.
 */
export async function qualifyBatchScopeScreen({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const results = [];
  const failures = [];
  const issuer = 'https://batch-scope.example.test';
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRows = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows);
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
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });

  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const jobs = [];
  const devices = [];
  const users = [];
  let seededConnection = false;
  let seededCredential = null;
  let seededRequester = null;

  const principal = async (displayName, { enabled = true } = {}) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s2b1-${randomUUID()}@example.org`, displayName, enabled],
    );
    principals.push(id);
    return id;
  };

  let connection = (
    await adminRow('SELECT * FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  if (!connection) {
    connection = 'C0s2b1fixture';
    seededRequester = await principal('requested by the fixture');
    const credential = randomUUID();
    await admin(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,6001,$2,NULL,$3,$4)',
      [credential, connection, '123456', 'admin@example.org'],
    );
    seededCredential = credential;
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,6001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        connection,
        credential,
        JSON.stringify({
          customerId: connection,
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
  const customer = connection;

  // Baseline section 8: the six OrgUnits under their Google ancestors.
  const units = [
    {
      orgUnitId: '03ph8a2z1root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
    },
    {
      orgUnitId: '03ph8a2z1district',
      name: 'District Office',
      orgUnitPath: '/District Office',
      parentOrgUnitId: '03ph8a2z1root',
    },
    {
      orgUnitId: '03ph8a2z1schools',
      name: 'Schools',
      orgUnitPath: '/Schools',
      parentOrgUnitId: '03ph8a2z1root',
    },
    {
      orgUnitId: '03ph8a2z1smith',
      name: 'Smith',
      orgUnitPath: '/Schools/Smith',
      parentOrgUnitId: '03ph8a2z1schools',
    },
    {
      orgUnitId: '03ph8a2z1students',
      name: 'Students',
      orgUnitPath: '/Schools/Smith/Students',
      parentOrgUnitId: '03ph8a2z1smith',
    },
    {
      orgUnitId: '03ph8a2z1staff',
      name: 'Staff',
      orgUnitPath: '/Schools/Smith/Staff',
      parentOrgUnitId: '03ph8a2z1smith',
    },
    {
      orgUnitId: '03ph8a2z1jones',
      name: 'Jones',
      orgUnitPath: '/Schools/Jones',
      parentOrgUnitId: '03ph8a2z1schools',
    },
    {
      orgUnitId: '03ph8a2z1jstudents',
      name: 'Jones Students',
      orgUnitPath: '/Schools/Jones/Students',
      parentOrgUnitId: '03ph8a2z1jones',
    },
  ];
  const savedUnits = (
    await adminRow(
      "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
      [customer],
    )
  ).rows;
  await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
  for (const unit of units)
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

  const jobRequester = await principal('job requester');
  const techLee = await principal('tech.lee@example.org');
  const leadDiaz = await principal('lead.diaz@example.org');
  const bulkWriter = await principal('bulk and write different collections');
  const schemaHolder = await principal('schema manager');
  const disabledSchema = await principal('disabled schema manager', {
    enabled: false,
  });
  const disabledTech = await principal('disabled technician', {
    enabled: false,
  });
  const noneHolder = await principal('no coverage');
  const wholeDomain = await principal('whole domain');
  // S4-B2: the persons of a user move. The first two hold no Device Write.
  const smithMover = await principal('user write over Smith');
  const northMover = await principal('user write over Smith and Jones');
  const deviceMover = await principal('user write over Smith, all devices');
  const deviceWriter = await principal('no user write, all devices');
  // This person writes users in Smith and devices in Jones, and reads both kinds in both. The
  // write right of the other kind at a destination opens no move.
  const splitWriter = await principal('user write in Smith, devices in Jones');

  const roleOf = async (name, actions) => {
    const id = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      `${name} ${randomUUID().slice(0, 8)}`,
    ]);
    roles.push(id);
    for (const action of actions)
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const collectionOf = async (name, entries) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, `${name} ${randomUUID().slice(0, 8)}`],
    );
    collections.push(id);
    for (const [orgUnitId, includeDescendants] of entries)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, orgUnitId, includeDescendants, customer],
      );
    return id;
  };
  const assign = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    assignments.push(id);
    return id;
  };
  const recompute = (ids) =>
    admin('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);

  const smithCollection = await collectionOf('Smith Elementary', [
    ['03ph8a2z1smith', true],
  ]);
  const jonesCollection = await collectionOf('Jones Middle', [
    ['03ph8a2z1jones', true],
  ]);
  const northCollection = await collectionOf('North Cluster', [
    ['03ph8a2z1smith', true],
    ['03ph8a2z1jones', true],
  ]);
  const technicianRole = await roleOf('Building Technician', [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:commands',
    'devices:status',
    'users:read',
  ]);
  const techLeadRole = await roleOf('Tech Lead', [
    'devices:read',
    'users:read',
    'jobs:read',
  ]);
  const bulkRole = await roleOf('Bulk Actions', [
    'devices:bulk-actions',
    'users:bulk-actions',
  ]);
  const writerRole = await roleOf('Writers', ['devices:write', 'users:write']);
  const schemaRole = await roleOf('Schema Manager', ['users:schema-manage']);
  const moverRole = await roleOf('User Movers', ['users:read', 'users:write']);

  await assign(techLee, technicianRole, smithCollection);
  await assign(leadDiaz, techLeadRole, northCollection);
  await assign(bulkWriter, bulkRole, smithCollection);
  await assign(bulkWriter, writerRole, jonesCollection);
  await assign(schemaHolder, schemaRole, smithCollection);
  await assign(schemaHolder, writerRole, jonesCollection);
  await assign(disabledSchema, schemaRole, smithCollection);
  await assign(disabledTech, technicianRole, smithCollection);
  await assign(smithMover, moverRole, smithCollection);
  await assign(northMover, moverRole, northCollection);
  await assign(deviceMover, moverRole, smithCollection);
  await assign(splitWriter, moverRole, smithCollection);
  await assign(splitWriter, techLeadRole, smithCollection);
  await assign(splitWriter, technicianRole, jonesCollection);
  for (const [person, action] of [
    [deviceMover, 'devices:write'],
    [deviceWriter, 'devices:write'],
    [deviceWriter, 'users:read'],
  ])
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3::jsonb)',
      [person, action, JSON.stringify({ kind: 'platform' })],
    );
  for (const action of [
    'devices:read',
    'devices:write',
    'users:read',
    'users:write',
    'users:schema-manage',
  ])
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3::jsonb)',
      [wholeDomain, action, JSON.stringify({ kind: 'platform' })],
    );
  await recompute([
    techLee,
    leadDiaz,
    bulkWriter,
    schemaHolder,
    disabledSchema,
    disabledTech,
    smithMover,
    northMover,
    deviceMover,
    splitWriter,
  ]);

  const W_DISTRICT = '/District Office';
  const W_SMITH = '/Schools/Smith';
  const W_STUDENTS = '/Schools/Smith/Students';
  const W_STAFF = '/Schools/Smith/Staff';
  const W_JONES = '/Schools/Jones';
  const W_JONES_STUDENTS = '/Schools/Jones/Students';

  const makeDevice = async (label, path, { removed = false } = {}) => {
    const id = `s2b1-dev-${label}-${randomUUID().slice(0, 8)}`;
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,clock_timestamp(),CASE WHEN $5 THEN clock_timestamp() END)`,
      [customer, id, `EX-S2B1-${id}`, path, removed],
    );
    devices.push(id);
    return id;
  };
  const makeUser = async (label, path, { removed = false } = {}) => {
    const id = `s2b1-user-${label}-${randomUUID().slice(0, 8)}`;
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,false,false,false,clock_timestamp(),CASE WHEN $5 THEN clock_timestamp() END)`,
      [customer, id, `${id}@example.org`, path, removed],
    );
    users.push(id);
    return id;
  };

  const devSmith = await makeDevice('smith', W_STUDENTS);
  const devSmithStaff = await makeDevice('staff', W_STAFF);
  const devJones = await makeDevice('jones', W_JONES_STUDENTS);
  const devRemoved = await makeDevice('removed', W_STUDENTS, { removed: true });
  const userSmith = await makeUser('smith', W_STUDENTS);
  const userJones = await makeUser('jones', W_JONES_STUDENTS);
  const userDistrict = await makeUser('district', W_DISTRICT);
  const userRemoved = await makeUser('removed', W_STUDENTS, { removed: true });

  let display = 700000 + Math.floor(Math.random() * 90000);
  const makeJob = async () => {
    const jobId = randomUUID();
    display += 1;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,correlation_id,target_count)
       VALUES($1,$2,$3,'device-update','devices','accepted',$4,1,$5,1)`,
      [jobId, `UPD-${display}`, customer, jobRequester, randomUUID()],
    );
    jobs.push(jobId);
    return jobId;
  };
  const executionFor = async (runSubject, trigger = 'start') => {
    const jobId = await makeJob();
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,run_subject)
       VALUES($1,$2,1,$3,$4,$5,$6)`,
      [
        executionId,
        jobId,
        trigger,
        `s2b1-${executionId}`,
        `${jobId}/${executionId}`,
        runSubject,
      ],
    );
    return executionId;
  };

  const screen = (executionId, items, customerId = customer) =>
    runtimeRows(
      'SELECT item_id,current_path,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
      [customerId, executionId, JSON.stringify(items)],
    );
  const outsideOf = async (executionId, item) => {
    const rows = await screen(executionId, [item]);
    assert.equal(rows.length, 1, 'one answer row for the one item');
    return rows[0].outside;
  };
  const screenText = (executionId, items, customerId = customer) =>
    runtime.query(
      'SELECT item_id,current_path,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
      [customerId, executionId, JSON.stringify(items)],
    );
  const deviceItem = (id, actions, path, destination) => {
    const item = { id, entity: 'device', actions };
    if (path !== undefined) item.path = path;
    if (destination !== undefined) item.destination = destination;
    return item;
  };
  const userItem = (id, actions, path, destination) => {
    const item = { id, entity: 'user', actions };
    if (path !== undefined) item.path = path;
    if (destination !== undefined) item.destination = destination;
    return item;
  };
  const schemaItem = (id, actions = ['users:schema-manage']) => ({
    id,
    actions,
  });

  try {
    await check(
      'S2B1-1: the screen is STABLE SECURITY DEFINER with the fixed search path and one signature',
      async () => {
        const fn = await adminRow(
          `SELECT p.prosecdef,p.provolatile,p.proconfig FROM pg_proc p
            WHERE p.oid='cc.screen_job_batch_scope(text,uuid,jsonb)'::regprocedure`,
        );
        assert.ok(fn, 'the screen function exists');
        assert.equal(fn.prosecdef, true);
        assert.equal(fn.provolatile, 's');
        assert.ok(
          fn.proconfig.some(
            (value) =>
              value.replace(/\s+/g, '') === 'search_path=pg_catalog,cc',
          ),
          'the search path is fixed to pg_catalog, cc',
        );
        const count = await adminRow(
          `SELECT count(*)::int AS count FROM pg_proc p
            JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='cc' AND p.proname='screen_job_batch_scope'`,
        );
        assert.equal(count.count, 1);
      },
    );

    await check(
      'S2B1-2: the runtime role holds EXECUTE on the screen, and PUBLIC and every other role hold none',
      async () => {
        const signature = 'cc.screen_job_batch_scope(text,uuid,jsonb)';
        const granted = async (role) =>
          (
            await adminRow(
              "SELECT has_function_privilege($1,$2,'EXECUTE') AS granted",
              [role, signature],
            )
          ).granted;
        assert.equal(await granted('cc-app'), true, 'the runtime role');
        assert.equal(await granted('public'), false, 'PUBLIC');
        assert.equal(await granted('cc-kestra'), false, 'the Kestra role');
        const acl = await adminRow(
          `SELECT p.proacl IS NULL AS default_acl,
                  COALESCE(
                    (SELECT bool_or(a.grantee=0) FROM aclexplode(p.proacl) a),
                    false
                  ) AS public_grant
             FROM pg_proc p
             WHERE p.oid=$1::regprocedure`,
          [signature],
        );
        assert.equal(
          acl.default_acl,
          false,
          'the function holds an explicit ACL',
        );
        assert.equal(acl.public_grant, false, 'PUBLIC holds no EXECUTE entry');

        const role = `cc-s2b1-probe-${randomUUID().slice(0, 8)}`;
        const superuser = await connect('postgres', 'cc-app');
        try {
          await superuser.query(
            `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          await superuser.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${role}"`,
          );
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO "${role}"`);
          assert.equal(await granted(role), false, 'the outsider role');
          const outsider = await connect(role, 'cc-app');
          try {
            const executionId = await executionFor(techLee, 'start');
            await rejectCode(
              outsider.query(
                'SELECT * FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
                [
                  customer,
                  executionId,
                  JSON.stringify([
                    deviceItem(devSmith, ['devices:read'], W_STUDENTS),
                  ]),
                ],
              ),
              '42501',
            );
          } finally {
            await close(outsider);
          }
        } finally {
          await superuser
            .query(`REVOKE ALL ON DATABASE "cc-app" FROM "${role}"`)
            .catch(() => undefined);
          await superuser
            .query(`REVOKE ALL ON SCHEMA cc FROM "${role}"`)
            .catch(() => undefined);
          await superuser
            .query(`DROP ROLE IF EXISTS "${role}"`)
            .catch(() => undefined);
          await close(superuser);
        }
      },
    );

    await check(
      'S2B1-3: case 1 answers outside for a run with no subject or a disabled subject on a device item and a user item',
      async () => {
        const noSubject = await executionFor(null, 'schedule');
        assert.equal(
          await outsideOf(
            noSubject,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the device item of a run without a subject',
        );
        assert.equal(
          await outsideOf(
            noSubject,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          true,
          'the user item of a run without a subject',
        );
        const disabled = await executionFor(disabledTech, 'start');
        assert.equal(
          await outsideOf(
            disabled,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the device item of a disabled subject',
        );
        assert.equal(
          await outsideOf(
            disabled,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          true,
          'the user item of a disabled subject',
        );
        const enabled = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            enabled,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          false,
          'the enabled technician control for the device item',
        );
        assert.equal(
          await outsideOf(
            enabled,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          false,
          'the enabled technician control for the user item',
        );
      },
    );

    await check(
      'S2B1-4: case 2 answers outside when the subject holds no coverage of one action on a device item and a user item',
      async () => {
        const technician = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(
              devSmith,
              ['devices:read', 'devices:export'],
              W_STUDENTS,
            ),
          ),
          true,
          'the device item misses the devices:export action',
        );
        assert.equal(
          await outsideOf(
            technician,
            userItem(userSmith, ['users:read', 'users:write'], W_STUDENTS),
          ),
          true,
          'the user item of a principal without users:write',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          false,
          'the device control with a held action',
        );
        const lead = await executionFor(leadDiaz, 'start');
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read', 'users:write'], W_STUDENTS),
          ),
          true,
          'the user item of the Tech Lead without users:write',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          false,
          'the user control with a held action',
        );
        const none = await executionFor(noneHolder, 'start');
        assert.equal(
          await outsideOf(
            none,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the device item of a subject with no coverage',
        );
        assert.equal(
          await outsideOf(
            none,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          true,
          'the user item of a subject with no coverage',
        );
      },
    );

    const missingDevice = `s2b1-dev-missing-${randomUUID().slice(0, 8)}`;
    const missingUser = `s2b1-user-missing-${randomUUID().slice(0, 8)}`;

    const scopedPrincipals = [
      techLee,
      leadDiaz,
      bulkWriter,
      schemaHolder,
      disabledSchema,
      disabledTech,
    ];

    await check(
      'S2B1-5: case 3 answers outside when the input path or the current path has no scope row on a device item and a user item',
      async () => {
        const technician = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          ),
          false,
          'the device item inside the Smith scope',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_JONES_STUDENTS),
          ),
          true,
          'the input path outside the Smith scope',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_STUDENTS.toLowerCase()),
          ),
          true,
          'the input path differs only in case',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], null),
          ),
          true,
          'a null input path of a scoped item',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], ''),
          ),
          true,
          'an empty input path of a scoped item',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devJones, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the current path outside the Smith scope',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmithStaff, ['devices:read'], W_STAFF),
          ),
          false,
          'a descendant unit of the collection entry',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_SMITH),
          ),
          false,
          'the collection entry unit itself is in scope',
        );
        const lead = await executionFor(leadDiaz, 'start');
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read'], W_STUDENTS),
          ),
          false,
          'the user item inside the North Cluster scope',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userJones, ['users:read'], W_JONES_STUDENTS),
          ),
          false,
          'the user item in Jones inside the North Cluster scope',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userDistrict, ['users:read'], W_STUDENTS),
          ),
          true,
          'the current path of the user item outside the North Cluster scope',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read'], W_DISTRICT),
          ),
          true,
          'the input path of the user item outside the North Cluster scope',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read'], W_STUDENTS.toLowerCase()),
          ),
          true,
          'the user input path differs only in case',
        );
        assert.equal(
          await outsideOf(lead, userItem(userSmith, ['users:read'], null)),
          true,
          'a null input path of the scoped user item',
        );
        assert.equal(
          await outsideOf(lead, userItem(userSmith, ['users:read'], '')),
          true,
          'an empty input path of the scoped user item',
        );
        assert.equal(
          await outsideOf(
            technician,
            userItem(userJones, ['users:read'], W_STUDENTS),
          ),
          true,
          'the user item in Jones for the Smith-only technician',
        );
      },
    );

    await check(
      'S2B1-6: case 4 answers outside when a move destination has no scope row of devices:write on a device item, and of users:write on a user item',
      async () => {
        const technician = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(
              devSmith,
              ['devices:read', 'devices:write'],
              W_STUDENTS,
              W_JONES_STUDENTS,
            ),
          ),
          true,
          'the device move to Jones from the Smith-only technician',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(
              devSmith,
              ['devices:read', 'devices:write'],
              W_STUDENTS,
              W_STAFF,
            ),
          ),
          false,
          'the device move inside the Smith scope',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(
              devSmith,
              ['devices:read', 'devices:write'],
              W_STUDENTS,
              '',
            ),
          ),
          true,
          'an empty destination has no scope row',
        );
        const lead = await executionFor(leadDiaz, 'start');
        assert.equal(
          await outsideOf(
            lead,
            deviceItem(
              devSmith,
              ['devices:read'],
              W_STUDENTS,
              W_JONES_STUDENTS,
            ),
          ),
          false,
          'a subject without devices:write coverage tests no destination',
        );
        assert.equal(
          await outsideOf(
            await executionFor(wholeDomain),
            deviceItem(
              devSmith,
              ['devices:read', 'devices:write'],
              W_STUDENTS,
              W_JONES_STUDENTS,
            ),
          ),
          false,
          'a subject with devices:write over all devices needs no scope row',
        );

        // A person with scoped devices:write needs its row at the destination. No other right counts.
        const write = ['devices:read', 'devices:write'];
        for (const [label, person, device, actions, from, to, outside] of [
          [
            'Device Write in the OU',
            splitWriter,
            devJones,
            write,
            W_JONES_STUDENTS,
            W_JONES,
            false,
          ],
          [
            'Device Read and User Write in the OU',
            splitWriter,
            devJones,
            write,
            W_JONES_STUDENTS,
            W_STAFF,
            true,
          ],
          [
            'an item that names devices:read alone, in scope',
            techLee,
            devSmith,
            ['devices:read'],
            W_STUDENTS,
            W_STAFF,
            false,
          ],
          [
            'an item that names devices:read alone',
            techLee,
            devSmith,
            ['devices:read'],
            W_STUDENTS,
            W_JONES_STUDENTS,
            true,
          ],
        ])
          for (const trigger of ['start', 'schedule'])
            assert.equal(
              await outsideOf(
                await executionFor(person, trigger),
                deviceItem(device, actions, from, to),
              ),
              outside,
              `a device move, ${trigger}: ${label}`,
            );

        // A user move needs users:write at both ends, whatever the person holds on devices.
        const both = ['users:read', 'users:write'];
        for (const [label, person, actions, destination, outside] of [
          ['a destination in scope', smithMover, both, W_STAFF, false],
          ['another OU', smithMover, both, W_JONES_STUDENTS, true],
          ['both OUs', northMover, both, W_JONES_STUDENTS, false],
          ['an OU in neither', northMover, both, W_DISTRICT, true],
          ['all devices', deviceMover, both, W_JONES_STUDENTS, true],
          ['User Write in the OU', splitWriter, both, W_STAFF, false],
          [
            'User Read and Device Write in the OU',
            splitWriter,
            both,
            W_JONES_STUDENTS,
            true,
          ],
          ['no User Write', leadDiaz, ['users:read'], W_JONES_STUDENTS, true],
          [
            'no User Write, Device Write in the OU',
            techLee,
            ['users:read'],
            W_STAFF,
            true,
          ],
          [
            'no User Write, all devices',
            deviceWriter,
            ['users:read'],
            W_JONES_STUDENTS,
            true,
          ],
          [
            'User Write at the destination alone',
            bulkWriter,
            ['users:write'],
            W_JONES_STUDENTS,
            true,
          ],
          [
            'an item that names users:read alone, in scope',
            smithMover,
            ['users:read'],
            W_STAFF,
            false,
          ],
          [
            'an item that names users:read alone',
            smithMover,
            ['users:read'],
            W_JONES_STUDENTS,
            true,
          ],
          ['an empty destination', smithMover, both, '', true],
          ['all users', wholeDomain, both, W_JONES_STUDENTS, false],
        ])
          for (const trigger of ['start', 'schedule'])
            assert.equal(
              await outsideOf(
                await executionFor(person, trigger),
                userItem(userSmith, actions, W_STUDENTS, destination),
              ),
              outside,
              `a user move, ${trigger}: ${label}`,
            );
      },
    );

    await check(
      'S2B1-7: case 5 answers outside when the inventory holds no live row of a scoped item on a device item and a user item',
      async () => {
        const technician = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(missingDevice, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the missing device row',
        );
        assert.equal(
          await outsideOf(
            technician,
            userItem(missingUser, ['users:read'], W_STUDENTS),
          ),
          true,
          'the missing user row',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devRemoved, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the removed device row',
        );
        assert.equal(
          await outsideOf(
            technician,
            userItem(userRemoved, ['users:read'], W_STUDENTS),
          ),
          true,
          'the removed user row',
        );
        const lead = await executionFor(leadDiaz, 'start');
        assert.equal(
          await outsideOf(
            lead,
            userItem(missingUser, ['users:read'], W_STUDENTS),
          ),
          true,
          'the missing user row of the Tech Lead',
        );
      },
    );

    await check(
      'S2B1-7b: a removed device and user answer their last stored path in current_path and keep the case 5 outside answer',
      async () => {
        const technician = await executionFor(techLee, 'start');
        const scopedRows = await screen(technician, [
          deviceItem(devRemoved, ['devices:read'], W_STUDENTS),
          userItem(userRemoved, ['users:read'], W_STUDENTS),
          deviceItem(missingDevice, ['devices:read'], W_STUDENTS),
          userItem(missingUser, ['users:read'], W_STUDENTS),
          deviceItem(devSmith, ['devices:read'], W_STUDENTS),
        ]);
        assert.deepEqual(scopedRows, [
          { item_id: devRemoved, current_path: W_STUDENTS, outside: true },
          { item_id: userRemoved, current_path: W_STUDENTS, outside: true },
          { item_id: missingDevice, current_path: null, outside: true },
          { item_id: missingUser, current_path: null, outside: true },
          {
            item_id: devSmith,
            current_path: '/Schools/Smith/Students',
            outside: false,
          },
        ]);
        const holder = await executionFor(wholeDomain, 'start');
        const allRows = await screen(holder, [
          deviceItem(devRemoved, ['devices:read'], null),
          userItem(userRemoved, ['users:read'], null),
        ]);
        assert.deepEqual(allRows, [
          { item_id: devRemoved, current_path: W_STUDENTS, outside: false },
          { item_id: userRemoved, current_path: W_STUDENTS, outside: false },
        ]);
        const scheduled = await executionFor(techLee, 'schedule');
        assert.deepEqual(
          await screen(scheduled, [
            deviceItem(devRemoved, ['devices:read'], null),
          ]),
          [{ item_id: devRemoved, current_path: W_STUDENTS, outside: true }],
        );
      },
    );

    await check(
      'S2B1-8: coverage all passes without a path or an inventory row on a device item and a user item',
      async () => {
        const holder = await executionFor(wholeDomain, 'start');
        assert.equal(
          await outsideOf(holder, deviceItem(devSmith, ['devices:read'], null)),
          false,
          'the whole-domain device item without a path',
        );
        assert.equal(
          await outsideOf(
            holder,
            deviceItem(devSmith, ['devices:read'], '/Nowhere/Path'),
          ),
          false,
          'the whole-domain device item with an unscoped path',
        );
        assert.equal(
          await outsideOf(
            holder,
            deviceItem(
              devSmith,
              ['devices:read', 'devices:write'],
              W_STUDENTS,
              W_JONES_STUDENTS,
            ),
          ),
          false,
          'the whole-domain device move needs no destination scope row',
        );
        assert.equal(
          await outsideOf(
            holder,
            userItem(userSmith, ['users:read', 'users:write'], null),
          ),
          false,
          'the whole-domain user item without a path',
        );
        assert.equal(
          await outsideOf(
            holder,
            deviceItem(missingDevice, ['devices:read'], null),
          ),
          false,
          'the whole-domain device item without an inventory row',
        );
        assert.equal(
          await outsideOf(holder, userItem(missingUser, ['users:read'], null)),
          false,
          'the whole-domain user item without an inventory row',
        );
        assert.equal(
          await outsideOf(holder, schemaItem('s2b1-schema-all')),
          false,
          'the whole-domain schema item without a path',
        );
      },
    );

    await check(
      'S2B1-9: bulk actions in one collection and write in another refuse the item for a device and a user',
      async () => {
        const execution = await executionFor(bulkWriter, 'start');
        assert.equal(
          await outsideOf(
            execution,
            deviceItem(
              devSmith,
              ['devices:bulk-actions', 'devices:write'],
              W_STUDENTS,
            ),
          ),
          true,
          'the device item in Smith holds bulk actions but not write',
        );
        assert.equal(
          await outsideOf(
            execution,
            deviceItem(
              devJones,
              ['devices:bulk-actions', 'devices:write'],
              W_JONES_STUDENTS,
            ),
          ),
          true,
          'the device item in Jones holds write but not bulk actions',
        );
        assert.equal(
          await outsideOf(
            execution,
            userItem(
              userSmith,
              ['users:bulk-actions', 'users:write'],
              W_STUDENTS,
            ),
          ),
          true,
          'the user item in Smith holds bulk actions but not write',
        );
        assert.equal(
          await outsideOf(
            execution,
            userItem(
              userJones,
              ['users:bulk-actions', 'users:write'],
              W_JONES_STUDENTS,
            ),
          ),
          true,
          'the user item in Jones holds write but not bulk actions',
        );
        assert.equal(
          await outsideOf(
            execution,
            deviceItem(devSmith, ['devices:bulk-actions'], W_STUDENTS),
          ),
          false,
          'the bulk-action control in its collection',
        );
        assert.equal(
          await outsideOf(
            execution,
            deviceItem(devJones, ['devices:write'], W_JONES_STUDENTS),
          ),
          false,
          'the write control in its collection',
        );
        assert.equal(
          await outsideOf(
            execution,
            userItem(userSmith, ['users:bulk-actions'], W_STUDENTS),
          ),
          false,
          'the user bulk-action control in its collection',
        );
        assert.equal(
          await outsideOf(
            execution,
            userItem(userJones, ['users:write'], W_JONES_STUDENTS),
          ),
          false,
          'the user write control in its collection',
        );
      },
    );

    await check(
      'S2B1-10: an action without a path passes for a scoped holder, and a lost action or a disabled subject answers outside',
      async () => {
        const holder = await executionFor(schemaHolder, 'start');
        const before = await screen(holder, [schemaItem('s2b1-schema-1')]);
        assert.deepEqual(before, [
          {
            item_id: 's2b1-schema-1',
            current_path: null,
            outside: false,
          },
        ]);
        const withNullEntity = await screen(holder, [
          {
            id: 's2b1-schema-2',
            entity: null,
            actions: ['users:schema-manage'],
            path: null,
          },
        ]);
        assert.equal(withNullEntity[0].outside, false);
        const withDestination = await screen(holder, [
          {
            id: 's2b1-schema-destination',
            actions: ['users:schema-manage'],
            destination: W_SMITH,
          },
        ]);
        assert.equal(
          withDestination[0].outside,
          false,
          'the pathless action tests cases 1 and 2 only, so a destination moves no answer',
        );
        const disabled = await executionFor(disabledSchema, 'start');
        assert.equal(
          await outsideOf(disabled, schemaItem('s2b1-schema-3')),
          true,
          'the disabled schema holder',
        );
        await admin(
          'DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action=$2',
          [schemaRole, 'users:schema-manage'],
        );
        assert.equal(
          await outsideOf(holder, schemaItem('s2b1-schema-4')),
          true,
          'the schema holder after the role lost the action',
        );
      },
    );

    await check(
      'S2B1-11: an item without an entity that names another action is refused',
      async () => {
        const holder = await executionFor(schemaHolder, 'start');
        const call = (items) => rejectCode(screenText(holder, items), '22023');
        await call([{ id: 's2b1-noentity-1', actions: ['devices:read'] }]);
        await call([{ id: 's2b1-noentity-2', actions: ['users:write'] }]);
        await call([
          { id: 's2b1-noentity-3', actions: ['users:read', 'users:write'] },
        ]);
        await call([
          {
            id: 's2b1-noentity-4',
            entity: null,
            actions: ['users:schema-manage', 'devices:read'],
          },
        ]);
        await call([
          {
            id: 's2b1-noentity-5',
            entity: 'device',
            actions: ['devices:read'],
          },
          { id: 's2b1-noentity-6', actions: ['devices:read'] },
        ]);
      },
    );

    await check(
      'S2B1-12: the function refuses invalid items, unknown actions, and a missing or foreign execution',
      async () => {
        const executionId = await executionFor(techLee, 'start');
        const items = [deviceItem(devSmith, ['devices:read'], W_STUDENTS)];
        await rejectCode(
          runtime.query(
            'SELECT * FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
            ['C0othercustomer', executionId, JSON.stringify(items)],
          ),
          '22023',
        );
        await rejectCode(
          runtime.query(
            'SELECT * FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
            [customer, randomUUID(), JSON.stringify(items)],
          ),
          '22023',
        );
        await rejectCode(
          runtime.query(
            'SELECT * FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
            [null, executionId, JSON.stringify(items)],
          ),
          '22023',
        );
        const call = (value) =>
          rejectCode(
            runtime.query(
              'SELECT * FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
              [customer, executionId, value],
            ),
            '22023',
          );
        await call(null);
        await call(JSON.stringify({}));
        await call(JSON.stringify(['x']));
        for (const bad of [
          [{ actions: ['users:schema-manage'] }],
          [{ id: '', actions: ['users:schema-manage'] }],
          [{ id: 7, actions: ['users:schema-manage'] }],
          [{ id: 'x'.repeat(257), actions: ['users:schema-manage'] }],
          [{ id: 'x' }],
          [{ id: 'x', actions: [] }],
          [{ id: 'x', actions: 'users:schema-manage' }],
          [{ id: 'x', actions: [null] }],
          [{ id: 'x', actions: [''] }],
          [{ id: 'x', actions: ['users:schema-manage', 7] }],
          [{ id: 'x', actions: ['devices:bogus'] }],
          [{ id: 'x', entity: 'org', actions: ['users:schema-manage'] }],
          [{ id: 'x', entity: 7, actions: ['users:schema-manage'] }],
          [
            {
              id: 'x',
              actions: ['users:schema-manage'],
              path: 7,
            },
          ],
          [
            {
              id: 'x',
              actions: ['users:schema-manage'],
              destination: {},
            },
          ],
          [
            deviceItem(devSmith, ['devices:read'], W_STUDENTS),
            { id: 'x', actions: ['devices:read'] },
          ],
        ])
          await call(JSON.stringify(bad));
      },
    );

    await check(
      'S2B1-13: the screen returns one row per item in input order with its current path',
      async () => {
        const technician = await executionFor(techLee, 'start');
        const rows = await screen(technician, [
          deviceItem(devSmith, ['devices:read'], W_STUDENTS),
          userItem(userSmith, ['users:read'], W_STUDENTS),
          deviceItem(devJones, ['devices:read'], W_STUDENTS),
          deviceItem(missingDevice, ['devices:read'], W_STUDENTS),
        ]);
        assert.deepEqual(rows, [
          {
            item_id: devSmith,
            current_path: W_STUDENTS,
            outside: false,
          },
          {
            item_id: userSmith,
            current_path: W_STUDENTS,
            outside: false,
          },
          {
            item_id: devJones,
            current_path: W_JONES_STUDENTS,
            outside: true,
          },
          {
            item_id: missingDevice,
            current_path: null,
            outside: true,
          },
        ]);
        assert.deepEqual(await screen(technician, []), []);
        const holder = await executionFor(wholeDomain, 'start');
        assert.deepEqual(await screen(holder, [schemaItem('s2b1-schema-5')]), [
          { item_id: 's2b1-schema-5', current_path: null, outside: false },
        ]);
      },
    );

    await check(
      'S2B1-14: a scheduled run tests the current path only on a device item and a user item',
      async () => {
        const technician = await executionFor(techLee, 'schedule');
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devSmith, ['devices:read'], W_JONES_STUDENTS),
          ),
          false,
          'the scheduled device item ignores the old input path',
        );
        assert.equal(
          await outsideOf(
            technician,
            deviceItem(devJones, ['devices:read'], W_STUDENTS),
          ),
          true,
          'the scheduled device item current path outside the Smith scope',
        );
        const lead = await executionFor(leadDiaz, 'schedule');
        assert.equal(
          await outsideOf(
            lead,
            userItem(userSmith, ['users:read'], W_DISTRICT),
          ),
          false,
          'the scheduled user item ignores the old input path',
        );
        assert.equal(
          await outsideOf(
            lead,
            userItem(userDistrict, ['users:read'], W_STUDENTS),
          ),
          true,
          'the scheduled user item current path outside the North Cluster scope',
        );
      },
    );

    await check(
      'S2B1-15: a scheduled run after an OrgUnit rename keeps its devices, and a start run does not',
      async () => {
        const startExec = await executionFor(techLee, 'start');
        const scheduleExec = await executionFor(techLee, 'schedule');
        const leadStart = await executionFor(leadDiaz, 'start');
        const leadSchedule = await executionFor(leadDiaz, 'schedule');
        const newSmith = '/Schools/Smith Elementary';
        const newStudents = `${newSmith}/Students`;
        await admin(
          `UPDATE cc.org_units SET org_unit_path=$2 || substr(org_unit_path,length($1)+1)
            WHERE customer_id=$3 AND (org_unit_path=$1 OR left(org_unit_path,length($1)+1)=$1||'/')`,
          [W_SMITH, newSmith, customer],
        );
        for (const [table, key, rows] of [
          ['devices', 'device_id', devices],
          ['users', 'user_id', users],
        ])
          await admin(
            `UPDATE cc.${table} SET org_unit_path=$2 || substr(org_unit_path,length($1)+1)
              WHERE customer_id=$3 AND ${key}=ANY($4::text[]) AND
                (org_unit_path=$1 OR left(org_unit_path,length($1)+1)=$1||'/')`,
            [W_SMITH, newSmith, customer, rows],
          );
        await recompute(scopedPrincipals);
        const oldDevice = deviceItem(devSmith, ['devices:read'], W_STUDENTS);
        const scheduleRows = await screen(scheduleExec, [oldDevice]);
        assert.deepEqual(
          scheduleRows,
          [
            {
              item_id: devSmith,
              current_path: newStudents,
              outside: false,
            },
          ],
          'the scheduled run keeps the renamed device',
        );
        const startRows = await screen(startExec, [oldDevice]);
        assert.deepEqual(
          startRows,
          [
            {
              item_id: devSmith,
              current_path: newStudents,
              outside: true,
            },
          ],
          'the start run of the confirm keeps no device after the rename',
        );
        const newStart = await executionFor(techLee, 'start');
        assert.equal(
          await outsideOf(
            newStart,
            deviceItem(devSmith, ['devices:read'], newStudents),
          ),
          false,
          'the control with the new input path',
        );
        const oldUser = userItem(userSmith, ['users:read'], W_STUDENTS);
        assert.deepEqual(
          await screen(leadSchedule, [oldUser]),
          [
            {
              item_id: userSmith,
              current_path: newStudents,
              outside: false,
            },
          ],
          'the scheduled user run keeps the renamed user',
        );
        assert.deepEqual(
          await screen(leadStart, [oldUser]),
          [
            {
              item_id: userSmith,
              current_path: newStudents,
              outside: true,
            },
          ],
          'the start user run answers outside after the rename',
        );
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
    await restore('devices', () =>
      admin(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
        [customer, devices],
      ),
    );
    await restore('users', () =>
      admin(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
        [customer, users],
      ),
    );
    await restore('org units', async () => {
      await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(savedUnits)],
      );
    });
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
      admin('DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])', [
        principals,
      ]),
    );
  }
  if (failures.length)
    throw new Error(`batch scope screen: ${failures.join(' | ')}`);
  return results;
}
