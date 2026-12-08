import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * S1-B3 (design section 4 row): the E9 sync follow-ups of a changed OU path. Every check states the
 * principal, the grants or assignments, the mark, and the running sync first. Marks come from the
 * migrator, syncs from the production request, claim, and finish functions, and every time comes
 * from the database clock and is read as text when a later call compares it. The suite deletes the
 * rows it adds, restores the rows it changes, and leaves the principals with unique subjects.
 */
export async function qualifySyncFollowUp({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
  const principals = [];
  const grants = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const changes = [];
  const correlations = [];
  const jobs = [];
  const saved = {
    device: (
      await migrator.query(
        'SELECT * FROM cc.device_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).rows[0],
    user: (
      await migrator.query(
        'SELECT * FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).rows[0],
    connection,
  };
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const sql = (text, values = []) => migrator.query(text, values);
  // The reserve reads an existing state row. A database that no sync has touched yet takes one
  // here, and the cleanup removes it when it was absent at the start.
  for (const [table, key] of [
    ['device_sync_state', 'device'],
    ['user_sync_state', 'user'],
  ])
    if (!saved[key])
      await sql(`INSERT INTO cc.${table}(customer_id) VALUES($1)`, [customer]);
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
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
  const rejects = async (promise, expected = {}) => {
    try {
      await promise;
    } catch (error) {
      if (expected.code && error.code !== expected.code)
        throw new Error(
          `error ${error.code} instead of ${expected.code}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };
  const text = async (query) =>
    (await migrator.query(query)).rows[0]?.now ?? null;
  const now = () => text('SELECT clock_timestamp()::text AS now');
  const readAction = (type) =>
    type === 'device' ? 'devices:read' : 'users:read';

  /** A platform user of the fixture. */
  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b3-${label}-${randomUUID()}`, `S1B3 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const grant = async (principalId, action) => {
    await sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(platform)],
    );
    grants.push(principalId);
  };
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  const personWithGrants = async (label, actions, options = {}) => {
    const id = await principal(label, options);
    for (const action of actions) await grant(id, action);
    return id;
  };
  /** A platform user that holds every action at platform scope, as bootstrap confirms one. */
  const platformAdmin = async (label) => {
    const id = await principal(label);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions) await grant(id, action);
    return id;
  };
  const roleOf = async (name, actions) => {
    const id = randomUUID();
    await sql('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    roles.push(id);
    for (const action of actions)
      await sql(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const collectionOf = async (name, entries = []) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    collections.push(id);
    for (const [orgUnitId, includeDescendants] of entries)
      await sql(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
          VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, orgUnitId, includeDescendants, customer],
      );
    return id;
  };
  const assignmentOf = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    assignments.push(id);
    return id;
  };
  const recompute = (ids) =>
    sql('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const coversDomain = (principalId, action) =>
    answer(runtime, 'SELECT cc.asset_covers_domain($1,$2,$3) AS result', [
      principalId,
      1,
      action,
    ]);
  const publish = (units, requester) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      generation,
      JSON.stringify(units),
      requester,
    ]);
  let hierarchy = false;
  const ensureHierarchy = async () => {
    if (hierarchy) return;
    const requester = await principal('hierarchy-requester');
    await publish(UNITS, requester);
    hierarchy = true;
  };

  /** The production request, claim, and finish of one entity type. */
  const request = async (type, actor, id = randomUUID()) => {
    jobs.push(id);
    return answer(
      migrator,
      `SELECT cc.request_${type}_sync($1,$2,$3,$4,$5,$6) AS result`,
      [actor, 1, customer, generation, id, randomUUID()],
    );
  };
  const claim = async (type, id) => {
    const attempt = randomUUID();
    await answer(migrator, `SELECT cc.claim_${type}_sync($1,$2,$3) AS result`, [
      customer,
      id,
      attempt,
    ]);
    return attempt;
  };
  const finish = (type, id, attempt, failure = null) =>
    type === 'device'
      ? answer(
          migrator,
          'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
          [customer, id, attempt, failure, null],
        )
      : answer(migrator, 'SELECT cc.finish_user_sync($1,$2,$3,$4) AS result', [
          customer,
          id,
          attempt,
          failure,
        ]);
  /** The two new functions, called by the runtime role. */
  const reserve = (type, id = randomUUID()) =>
    answer(runtime, 'SELECT cc.reserve_sync_follow_up($1,$2,$3,$4) AS result', [
      customer,
      type,
      id,
      randomUUID(),
    ]);
  const abandon = (type, id) =>
    answer(runtime, 'SELECT cc.abandon_sync_follow_up($1,$2,$3) AS result', [
      customer,
      type,
      id,
    ]);

  const stateOf = async (type) =>
    (
      await sql(`SELECT * FROM cc.${type}_sync_state WHERE customer_id=$1`, [
        customer,
      ])
    ).rows[0] ?? null;
  const headerOf = async (id) =>
    (await sql('SELECT * FROM cc.jobs WHERE job_id=$1', [id])).rows[0] ?? null;
  const headerCount = async (id) =>
    (
      await sql('SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1', [
        id,
      ])
    ).rows[0].count;
  const markFor = (type, person, offset) =>
    sql(
      `UPDATE cc.${type}_sync_state SET follow_up_by=$1,
        follow_up_after=clock_timestamp()+interval '${offset}' WHERE customer_id=$2`,
      [person, customer],
    );
  const markText = async (type) =>
    (
      await sql(
        `SELECT follow_up_after::text AS at FROM cc.${type}_sync_state WHERE customer_id=$1`,
        [customer],
      )
    ).rows[0].at;
  /** Five minutes before and after the call bounds the restored mark (EC18). */
  const fiveMinutes = async (type, before, after) =>
    (
      await sql(
        `SELECT ($1::timestamptz+interval '5 minutes')<=$2::timestamptz AND
          $2::timestamptz<=($3::timestamptz+interval '5 minutes') AS ok`,
        [before, await markText(type), after],
      )
    ).rows[0].ok;
  /** A clean state row for the next check: no sync, no mark, and no header of an earlier check. */
  const reset = async () => {
    for (const job of jobs.splice(0))
      await sql('DELETE FROM cc.jobs WHERE job_id=$1', [job]);
    for (const type of ['device', 'user'])
      await sql(
        `UPDATE cc.${type}_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,
          sync_attempt=NULL,sync_started_at=NULL,sync_expires_at=NULL,correlation_id=NULL,
          follow_up_by=NULL,follow_up_after=NULL WHERE customer_id=$1`,
        [customer],
      );
  };
  const restoreRow = async (
    table,
    row,
    key = 'customer_id',
    keyValue = customer,
  ) => {
    if (!row) {
      await sql(`DELETE FROM cc.${table} WHERE ${key}=$1`, [keyValue]);
      return;
    }
    const columns = Object.keys(row).filter((column) => column !== key);
    await sql(
      `UPDATE cc.${table} SET ${columns.map((column, index) => `${column}=$${index + 2}`).join(',')} WHERE ${key}=$1`,
      [keyValue, ...columns.map((column) => row[column])],
    );
  };

  try {
    // R1: the due time of a mark.
    for (const type of ['device', 'user']) {
      await check(
        `R1 ${type}: a mark one minute after the clock answers none and creates no header; a mark one second before answers reserved`,
        async () => {
          // Preconditions: person R1 with the platform <action> grant, no sync, then a mark at +1 minute and at -1 second.
          await reset();
          const person = await personWithGrants(`r1-${type}`, [
            readAction(type),
          ]);
          const late = randomUUID();
          await markFor(type, person, '1 minute');
          const before = await stateOf(type);
          assert.deepEqual(await reserve(type, late), { outcome: 'none' });
          assert.equal(
            await headerCount(late),
            0,
            'A mark in the future creates no header.',
          );
          const after = await stateOf(type);
          assert.deepEqual(
            [after.follow_up_by, after.follow_up_after],
            [before.follow_up_by, before.follow_up_after],
            'A mark in the future stays.',
          );
          await markFor(type, person, '-1 second');
          const due = randomUUID();
          jobs.push(due);
          assert.deepEqual(await reserve(type, due), { outcome: 'reserved' });
          assert.equal(await headerCount(due), 1);
          const cleared = await stateOf(type);
          assert.deepEqual(
            [cleared.follow_up_by, cleared.follow_up_after],
            [null, null],
            'The reserve clears the mark.',
          );
        },
      );
    }

    // R2: the authority re-check, in the order of the design.
    for (const type of ['device', 'user']) {
      await check(
        `R2 ${type} disabled: a disabled person with a platform grant is refused, the mark and the state row stay, and no header exists`,
        async () => {
          // Preconditions: person R2 disabled with the platform <action> grant, no sync, one due mark.
          await reset();
          const person = await personWithGrants(
            `r2-disabled-${type}`,
            [readAction(type)],
            { enabled: false },
          );
          assert.equal((await versionOf(person)).enabled, false);
          await markFor(type, person, '-1 second');
          const before = await stateOf(type);
          const id = randomUUID();
          assert.deepEqual(await reserve(type, id), { outcome: 'refused' });
          assert.equal(await headerCount(id), 0);
          const after = await stateOf(type);
          assert.deepEqual(after, before, 'A refusal changes no state row.');
        },
      );
    }
    await check(
      'R2 cross-action: a person with only users:read is refused a device reserve and reserves a user reserve',
      async () => {
        // Preconditions: person R2 with only the platform users:read grant, two due marks, no sync.
        await reset();
        const person = await personWithGrants('r2-users-only', ['users:read']);
        await markFor('device', person, '-1 second');
        const deviceId = randomUUID();
        assert.deepEqual(await reserve('device', deviceId), {
          outcome: 'refused',
        });
        assert.equal(await headerCount(deviceId), 0);
        const deviceState = await stateOf('device');
        assert.equal(
          deviceState.follow_up_by,
          person,
          'The device mark stays.',
        );
        await markFor('user', person, '-1 second');
        const userId = randomUUID();
        jobs.push(userId);
        assert.deepEqual(await reserve('user', userId), {
          outcome: 'reserved',
        });
        assert.equal(await headerCount(userId), 1);
      },
    );
    for (const type of ['device', 'user'])
      for (const [includeDescendants, outcome] of [
        [true, 'reserved'],
        [false, 'refused'],
      ])
        await check(
          `R2 ${type} assignment includeDescendants=${includeDescendants}: an ordinary root assignment answers ${outcome}`,
          async () => {
            // Preconditions: person R2 with one ordinary assignment of the root unit, Include descendants on or off, and no grant.
            await reset();
            await ensureHierarchy();
            const person = await principal(
              `r2-domain-${type}-${includeDescendants}`,
            );
            const roleId = await roleOf(
              `r2-role-${type}-${includeDescendants}`,
              [readAction(type)],
            );
            const collectionId = await collectionOf(
              `r2-collection-${type}-${includeDescendants}`,
              [[ROOT, includeDescendants]],
            );
            await assignmentOf(person, roleId, collectionId);
            await recompute([person]);
            assert.equal(
              await coversDomain(person, readAction(type)),
              includeDescendants,
            );
            await markFor(type, person, '-1 second');
            const id = randomUUID();
            if (outcome === 'reserved') jobs.push(id);
            assert.deepEqual(await reserve(type, id), { outcome });
            assert.equal(await headerCount(id), outcome === 'reserved' ? 1 : 0);
            if (outcome === 'refused')
              assert.equal((await stateOf(type)).follow_up_by, person);
          },
        );

    // R3: the authority check after the last blocking lock, in two sessions.
    for (const type of ['device', 'user']) {
      await check(
        `R3 ${type}: the reserve waits on the global access lock and then refuses a person that the open change disabled; the control reserves`,
        async () => {
          // Preconditions: platform administrator R3 actor, mark person with the platform <action> grant, an enabled control person, a disabled control target, and a due mark.
          await reset();
          const actor = await platformAdmin('r3-actor');
          const person = await personWithGrants(`r3-person-${type}`, [
            readAction(type),
          ]);
          const controlPerson = await personWithGrants(
            `r3-control-person-${type}`,
            [readAction(type)],
          );
          const controlTarget = await principal('r3-control-target', {
            enabled: false,
          });
          await markFor(type, person, '-1 second');
          const holder = await connect('cc-migrator', 'cc-app');
          try {
            const holderPid = (
              await holder.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            // The wait is on the advisory lock that the holder granted, as in access-scope M2.
            const waitForGlobalLock = async (pid) => {
              for (let attempt = 0; attempt < 200; attempt++) {
                const blocked = (
                  await migrator.query(
                    `SELECT EXISTS(
                      SELECT 1 FROM pg_locks waiting
                      JOIN pg_locks held ON held.locktype='advisory' AND held.granted
                        AND held.classid=waiting.classid AND held.objid=waiting.objid
                        AND held.objsubid=waiting.objsubid
                      WHERE waiting.pid=$1 AND waiting.locktype='advisory' AND NOT waiting.granted
                        AND held.pid=$2) AS blocked`,
                    [pid, holderPid],
                  )
                ).rows[0].blocked;
                if (blocked) return true;
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              return false;
            };
            const change = async (target, targetVersion, enabled) => {
              const correlation = randomUUID();
              correlations.push(correlation);
              const result = await holder.query(
                'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb) AS result',
                [
                  actor,
                  1,
                  target,
                  targetVersion,
                  enabled,
                  '[]',
                  correlation,
                  '[]',
                ],
              );
              changes.push(result.rows[0].result.receiptId);
            };
            const personRow = await versionOf(person);
            await holder.query('BEGIN');
            await change(person, personRow.permission_version, false);
            const callerPid = (
              await runtime.query('SELECT pg_backend_pid() AS pid')
            ).rows[0].pid;
            const refusedId = randomUUID();
            const pending = reserve(type, refusedId);
            pending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(callerPid),
              true,
              'The reserve waits on the advisory lock.',
            );
            await holder.query('COMMIT');
            assert.deepEqual(await pending, { outcome: 'refused' });
            assert.equal(await headerCount(refusedId), 0);
            assert.equal(
              (await stateOf(type)).follow_up_by,
              person,
              'The refused reserve keeps the mark.',
            );
            // The control: the open change names another principal, and this mark person stays enabled.
            await markFor(type, controlPerson, '-1 second');
            await holder.query('BEGIN');
            const controlRow = await versionOf(controlTarget);
            await change(controlTarget, controlRow.permission_version, true);
            const controlId = randomUUID();
            jobs.push(controlId);
            const controlPending = reserve(type, controlId);
            controlPending.catch(() => undefined);
            assert.equal(
              await waitForGlobalLock(callerPid),
              true,
              'The control reserve waits too.',
            );
            await holder.query('COMMIT');
            assert.deepEqual(await controlPending, { outcome: 'reserved' });
            assert.equal(await headerCount(controlId), 1);
          } finally {
            await close(holder);
          }
        },
      );
    }

    // R4: a running sync keeps the mark, and an expired one is replaced.
    for (const type of ['device', 'user']) {
      await check(
        `R4 ${type}: a running sync keeps the mark, and an expired sync is replaced as interrupted`,
        async () => {
          // Preconditions: person R4 with the platform <action> grant, one running sync from the request function, and a due mark.
          await reset();
          const person = await personWithGrants(`r4-${type}`, [
            readAction(type),
          ]);
          const first = randomUUID();
          await request(type, person, first);
          await markFor(type, person, '-1 second');
          const before = await stateOf(type);
          const headerBefore = await headerOf(first);
          const second = randomUUID();
          assert.deepEqual(await reserve(type, second), { outcome: 'running' });
          assert.equal(await headerCount(second), 0);
          const after = await stateOf(type);
          assert.deepEqual(
            [after.sync_id, after.follow_up_by, after.follow_up_after],
            [before.sync_id, before.follow_up_by, before.follow_up_after],
            'The running sync and the mark stay.',
          );
          assert.deepEqual(
            await headerOf(first),
            headerBefore,
            'The running header stays.',
          );
          // The expired lease is replaced, and its header closes as interrupted.
          await sql(
            `UPDATE cc.${type}_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1`,
            [customer],
          );
          const third = randomUUID();
          jobs.push(third);
          assert.deepEqual(await reserve(type, third), { outcome: 'reserved' });
          const replaced = await headerOf(first);
          assert.equal(replaced.status, 'failed');
          assert.equal(replaced.failure, 'interrupted');
          assert.notEqual(replaced.finished_at, null);
          const replacedState = await stateOf(type);
          assert.equal(replacedState.sync_id, third);
          assert.equal(replacedState.failure, 'interrupted');
          assert.equal(replacedState.follow_up_by, null);
        },
      );
    }

    // R5: the reserve writes the rows of the request function and clears the mark.
    for (const type of ['device', 'user']) {
      await check(
        `R5 ${type}: the reserve writes the header and the state row of the request function and clears the mark`,
        async () => {
          // Preconditions: person R5 with the platform <action> grant, no sync, and one due mark.
          await reset();
          const person = await personWithGrants(`r5-${type}`, [
            readAction(type),
          ]);
          const requested = randomUUID();
          const correlation = randomUUID();
          jobs.push(requested);
          await answer(
            migrator,
            `SELECT cc.request_${type}_sync($1,$2,$3,$4,$5,$6) AS result`,
            [person, 1, customer, generation, requested, correlation],
          );
          const requestHeader = await headerOf(requested);
          const requestState = await stateOf(type);
          await reset();
          await markFor(type, person, '-1 second');
          const reserved = randomUUID();
          jobs.push(reserved);
          assert.deepEqual(
            await answer(
              runtime,
              'SELECT cc.reserve_sync_follow_up($1,$2,$3,$4) AS result',
              [customer, type, reserved, correlation],
            ),
            { outcome: 'reserved' },
          );
          const reserveHeader = await headerOf(reserved);
          const reserveState = await stateOf(type);
          const drop = (row, keys) =>
            Object.fromEntries(
              Object.entries(row).filter(([key]) => !keys.includes(key)),
            );
          const headerKeys = [
            'job_id',
            'display_id',
            'correlation_id',
            'created_at',
            'started_at',
            'changed_at',
          ];
          assert.deepEqual(
            drop(reserveHeader, headerKeys),
            drop(requestHeader, headerKeys),
            'The header equals the request header apart from the IDs and times.',
          );
          assert.deepEqual(
            drop(reserveState, [
              'sync_id',
              'sync_started_at',
              'sync_expires_at',
              'correlation_id',
            ]),
            drop(requestState, [
              'sync_id',
              'sync_started_at',
              'sync_expires_at',
              'correlation_id',
            ]),
            'The state row equals the request state apart from the IDs and times.',
          );
          assert.deepEqual(
            [reserveState.follow_up_by, reserveState.follow_up_after],
            [null, null],
          );
        },
      );
    }

    // A1 and A2: the abandon closes the sync and restores the mark after five minutes.
    for (const type of ['device', 'user']) {
      await check(
        `A1 ${type}: the abandon closes the reserved sync as orchestration-unavailable with the sync actor`,
        async () => {
          // Preconditions: person A1 with the platform <action> grant, one reserved sync, and no claim.
          await reset();
          const person = await personWithGrants(`a1-${type}`, [
            readAction(type),
          ]);
          await markFor(type, person, '-1 second');
          const id = randomUUID();
          jobs.push(id);
          assert.deepEqual(await reserve(type, id), { outcome: 'reserved' });
          assert.deepEqual(await abandon(type, id), { outcome: 'abandoned' });
          const state = await stateOf(type);
          assert.equal(state.failure, 'orchestration-unavailable');
          assert.equal(state.failure_requested_by, person);
          assert.deepEqual(
            [
              state.sync_id,
              state.sync_actor,
              state.sync_generation,
              state.sync_attempt,
              state.sync_expires_at,
            ],
            [null, null, null, null, null],
            'The abandon clears the sync fields.',
          );
          const header = await headerOf(id);
          assert.equal(header.status, 'failed');
          assert.equal(header.failure, 'orchestration-unavailable');
          assert.notEqual(header.finished_at, null);
        },
      );
      await check(
        `A2 ${type}: the abandon restores the sync actor with a five-minute delay, and the next reserve answers none`,
        async () => {
          // Preconditions: person A2 with the platform <action> grant, one reserved sync, and no claim.
          await reset();
          const person = await personWithGrants(`a2-${type}`, [
            readAction(type),
          ]);
          await markFor(type, person, '-1 second');
          const id = randomUUID();
          jobs.push(id);
          assert.deepEqual(await reserve(type, id), { outcome: 'reserved' });
          const before = await now();
          assert.deepEqual(await abandon(type, id), { outcome: 'abandoned' });
          const after = await now();
          const state = await stateOf(type);
          assert.equal(state.follow_up_by, person);
          assert.equal(
            await fiveMinutes(type, before, after),
            true,
            'The restored mark sits five minutes after the call.',
          );
          // The restored mark is five minutes ahead, so the next reserve answers none.
          const next = randomUUID();
          assert.deepEqual(await reserve(type, next), { outcome: 'none' });
          assert.equal(await headerCount(next), 0);
        },
      );
    }

    // A3: a newer mark person survives the abandon.
    for (const type of ['device', 'user']) {
      await check(
        `A3 ${type}: a mark that another person set after the reserve keeps that person and takes the five-minute time`,
        async () => {
          // Preconditions: person A3 that reserves, a second person that sets a newer mark, and no claim.
          await reset();
          const person = await personWithGrants(`a3-${type}`, [
            readAction(type),
          ]);
          const newer = await principal(`a3-newer-${type}`);
          await markFor(type, person, '-1 second');
          const id = randomUUID();
          jobs.push(id);
          assert.deepEqual(await reserve(type, id), { outcome: 'reserved' });
          await markFor(type, newer, '0 seconds');
          const before = await now();
          assert.deepEqual(await abandon(type, id), { outcome: 'abandoned' });
          const after = await now();
          assert.equal((await stateOf(type)).follow_up_by, newer);
          assert.equal(
            await fiveMinutes(type, before, after),
            true,
            'The newer mark takes the five-minute time.',
          );
        },
      );
    }

    // A4: the abandon fence.
    for (const type of ['device', 'user']) {
      const otherType = type === 'device' ? 'user' : 'device';
      await check(
        `A4 ${type}: a claimed sync, a missing header, another existing sync ID, and a finished header answer superseded and change no row`,
        async () => {
          // Preconditions: person A4 with both platform read grants, and one reserved sync for each case.
          await reset();
          const person = await personWithGrants(`a4-${type}`, [
            readAction('device'),
            readAction('user'),
          ]);
          const reserved = async (kind = type) => {
            await markFor(kind, person, '-1 second');
            const id = randomUUID();
            jobs.push(id);
            assert.deepEqual(await reserve(kind, id), { outcome: 'reserved' });
            return id;
          };
          // A claimed sync.
          const claimed = await reserved();
          await claim(type, claimed);
          let stateBefore = await stateOf(type);
          let headerBefore = await headerOf(claimed);
          assert.deepEqual(await abandon(type, claimed), {
            outcome: 'superseded',
          });
          assert.deepEqual(await stateOf(type), stateBefore);
          assert.deepEqual(await headerOf(claimed), headerBefore);
          assert.equal((await stateOf(type)).follow_up_by, null);
          // A missing header.
          await reset();
          const current = await reserved();
          stateBefore = await stateOf(type);
          headerBefore = await headerOf(current);
          assert.deepEqual(await abandon(type, randomUUID()), {
            outcome: 'superseded',
          });
          assert.deepEqual(await stateOf(type), stateBefore);
          assert.deepEqual(await headerOf(current), headerBefore);
          assert.equal((await stateOf(type)).follow_up_by, null);
          // Another existing, running, and unfinished header under the same customer: the other
          // entity's production reservation supplies it, and the state row still names `current`.
          await reset();
          const own = await reserved();
          const sibling = await reserved(otherType);
          const statesBefore = [await stateOf('device'), await stateOf('user')];
          const headersBefore = [await headerOf(own), await headerOf(sibling)];
          assert.deepEqual(
            statesBefore.map((row) => row.follow_up_by),
            [null, null],
            'Both marks are clear before the call.',
          );
          assert.deepEqual(await abandon(type, sibling), {
            outcome: 'superseded',
          });
          assert.deepEqual(
            [await stateOf('device'), await stateOf('user')],
            statesBefore,
            'Another existing sync ID changes no state row.',
          );
          assert.deepEqual(
            [await headerOf(own), await headerOf(sibling)],
            headersBefore,
            'Another existing sync ID changes no header.',
          );
          // A finished header: the finish clears the state, so the state names the finished header
          // again to isolate the header fence.
          await reset();
          const finished = await reserved();
          const attempt = await claim(type, finished);
          await finish(type, finished, attempt, 'request-failed');
          await sql(
            `UPDATE cc.${type}_sync_state SET sync_id=$1,sync_actor=$2,sync_generation=$3,
              sync_started_at=$4,sync_expires_at=clock_timestamp()+interval '1 minute'
              WHERE customer_id=$5`,
            [
              finished,
              person,
              generation,
              (await headerOf(finished)).started_at,
              customer,
            ],
          );
          stateBefore = await stateOf(type);
          headerBefore = await headerOf(finished);
          assert.deepEqual(await abandon(type, finished), {
            outcome: 'superseded',
          });
          assert.deepEqual(await stateOf(type), stateBefore);
          assert.deepEqual(await headerOf(finished), headerBefore);
          assert.equal((await stateOf(type)).follow_up_by, null);
        },
      );
    }

    // C1 to C3: the clear at a finish.
    for (const type of ['device', 'user']) {
      await check(
        `C1 ${type}: a successful sync that started after the mark clears it`,
        async () => {
          // Preconditions: person C1 with the platform <action> grant, a due mark, and one sync that starts after it.
          await reset();
          const person = await personWithGrants(`c1-${type}`, [
            readAction(type),
          ]);
          await markFor(type, person, '-1 second');
          const id = randomUUID();
          await request(type, person, id);
          const attempt = await claim(type, id);
          await finish(type, id, attempt);
          const state = await stateOf(type);
          assert.deepEqual(
            [state.follow_up_by, state.follow_up_after],
            [null, null],
            'A later successful finish clears the mark.',
          );
        },
      );
      await check(
        `C2 ${type}: a successful sync that started before the mark keeps it, and the next reserve answers reserved`,
        async () => {
          // Preconditions: person C2 with the platform <action> grant, one running sync, and a mark set after it started.
          await reset();
          const person = await personWithGrants(`c2-${type}`, [
            readAction(type),
          ]);
          const id = randomUUID();
          await request(type, person, id);
          const attempt = await claim(type, id);
          await markFor(type, person, '0 seconds');
          const marked = await markText(type);
          await finish(type, id, attempt);
          const state = await stateOf(type);
          assert.equal(state.follow_up_by, person);
          assert.equal(await markText(type), marked);
          const next = randomUUID();
          jobs.push(next);
          assert.deepEqual(await reserve(type, next), { outcome: 'reserved' });
        },
      );
      await check(`C3 ${type}: a failed finish keeps the mark`, async () => {
        // Preconditions: person C3 with the platform <action> grant, a due mark, and one sync that starts after it and fails.
        await reset();
        const person = await personWithGrants(`c3-${type}`, [readAction(type)]);
        await markFor(type, person, '-1 second');
        const id = randomUUID();
        await request(type, person, id);
        const attempt = await claim(type, id);
        await finish(type, id, attempt, 'request-failed');
        const state = await stateOf(type);
        assert.equal(state.follow_up_by, person);
        assert.notEqual(state.follow_up_after, null);
      });
    }

    // G1: the function privileges.
    await check(
      'G1: the runtime role executes both functions, and a role without the grant gets 42501 on each',
      async () => {
        // Preconditions: person G1 with both read grants, one due device mark, and a temporary role with schema usage only.
        await reset();
        const person = await personWithGrants('g1', [
          'devices:read',
          'users:read',
        ]);
        await markFor('device', person, '-1 second');
        const id = randomUUID();
        jobs.push(id);
        assert.deepEqual(await reserve('device', id), { outcome: 'reserved' });
        assert.deepEqual(await abandon('user', randomUUID()), {
          outcome: 'superseded',
        });
        const roleName = `cc-s1b3-outsider-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${roleName}"`,
          );
          await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${roleName}"`);
          outsider = await connect(roleName, 'cc-app');
          for (const [signature, call, values] of [
            [
              'reserve_sync_follow_up',
              'SELECT cc.reserve_sync_follow_up($1,$2,$3,$4) AS result',
              [customer, 'device', randomUUID(), randomUUID()],
            ],
            [
              'abandon_sync_follow_up',
              'SELECT cc.abandon_sync_follow_up($1,$2,$3) AS result',
              [customer, 'device', randomUUID()],
            ],
          ]) {
            const denied = await rejects(outsider.query(call, values), {
              code: '42501',
            });
            assert.match(
              denied.message,
              new RegExp(`permission denied for function ${signature}`),
              signature,
            );
          }
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM "${roleName}"`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM "${roleName}"`,
            );
            await adminSession.query(`DROP ROLE "${roleName}"`);
          }
          assert.equal(
            (
              await adminSession.query(
                'SELECT rolname FROM pg_roles WHERE rolname=$1',
                [roleName],
              )
            ).rowCount,
            0,
            'The temporary role remains',
          );
          await close(adminSession);
        }
      },
    );
  } finally {
    // The checks delete the rows they add and restore the rows they change.
    await sql(
      'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.access_assignments WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await sql(
      'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
    await sql(
      'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
    await sql(
      'DELETE FROM cc.access_role_actions WHERE role_id=ANY($1::uuid[])',
      [roles],
    );
    await sql('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
      roles,
    ]);
    await sql(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    for (const id of changes)
      await sql('DELETE FROM cc.application_access_changes WHERE id=$1', [id]);
    await sql(
      'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[]) OR correlation_id=ANY($2::uuid[])',
      [principals, correlations],
    );
    for (const job of jobs)
      await sql('DELETE FROM cc.jobs WHERE job_id=$1', [job]);
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    await restoreRow('device_sync_state', saved.device);
    await restoreRow('user_sync_state', saved.user);
    await restoreRow('google_connection', saved.connection, 'singleton', true);
  }

  if (failures.length)
    throw new Error(`sync follow-up: ${failures.join(' | ')}`);
  return results;
}

/** The root unit and one child. The root is the unit without a parent (OU design 7.3). */
const ROOT = 's1b3root';
const UNITS = [
  {
    orgUnitId: ROOT,
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 's1b3school',
    name: 'School',
    orgUnitPath: '/School',
    parentOrgUnitId: ROOT,
  },
];
