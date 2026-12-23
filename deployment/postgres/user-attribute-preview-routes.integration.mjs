import assert from 'node:assert/strict';
import { selectionTargetsSql } from '../../api/src/app/users/user-query.ts';
import { FULL_ACCESS } from '../../api/src/app/entity-kit/entity-scope.ts';

/**
 * K23: the selection read of the value preview routes. `UsersService.previewSelectionUsers` calls
 * the production `selectionTargetsSql`, so the check reads the cached users through that
 * statement: removed users stay out, the cached schema values and the observation timestamp come
 * back, and the row limit holds.
 */
export async function qualifyUserAttributePreviewRoutes({ migrator }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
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
  const one = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const hadSyncState =
    (
      await one(
        'SELECT count(*)::integer AS n FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      )
    ).n > 0;
  if (!hadSyncState)
    await migrator.query(
      `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
       VALUES($1,$2,clock_timestamp(),0) ON CONFLICT(customer_id) DO NOTHING`,
      [customer, generation],
    );

  try {
    await check(
      'K23 the selection read answers the cached users and leaves removed users out',
      async () => {
        const ids = ['k23-sel-1', 'k23-sel-2', 'k23-sel-3'];
        await migrator.query(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
                two_step_enrolled,custom_schemas,last_entity_sync,removed_at)
               VALUES($1,$2,$3,'/Students',false,false,true,$4,clock_timestamp(),
                 CASE WHEN $2='k23-sel-3' THEN clock_timestamp() ELSE NULL END)`,
          [
            customer,
            ids[0],
            'k23-sel-1@example.org',
            JSON.stringify({ StudentInfo: { Homeroom: 'B11' } }),
          ],
        );
        for (const [index, id] of ids.slice(1).entries())
          await migrator.query(
            `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
                  two_step_enrolled,custom_schemas,last_entity_sync,removed_at)
                 VALUES($1,$2,$3,'/Students',false,false,true,$4,clock_timestamp(),
                   CASE WHEN $2='k23-sel-3' THEN clock_timestamp() ELSE NULL END)`,
            [
              customer,
              id,
              `${id}@example.org`,
              JSON.stringify({
                StudentInfo: { Homeroom: index === 0 ? 'B12' : 'B13' },
              }),
            ],
          );
        const state = {
          terms: [],
          additions: ids,
          exceptions: [],
          changedAt: new Date().toISOString(),
        };
        const session = {
          principalId: '33333333-3333-4333-8333-333333333333',
          revision: 1,
          assetCoverage: [
            { action: 'users:read', coverage: 'all' },
            { action: 'users:write', coverage: 'all' },
            { action: 'users:bulk-actions', coverage: 'all' },
          ],
        };
        const sql = selectionTargetsSql(
          FULL_ACCESS,
          customer,
          state,
          100_001,
          session,
        );
        const rows = (await migrator.query(sql.text, sql.values)).rows;
        assert.deepEqual(
          rows.map((row) => row.user_id),
          ['k23-sel-1', 'k23-sel-2'],
        );
        assert.deepEqual(rows[0].custom_schemas, {
          StudentInfo: { Homeroom: 'B11' },
        });
        assert.ok(rows[0].last_entity_sync instanceof Date);
        assert.equal('outside_write_scope' in rows[0], false);
        const bounded = selectionTargetsSql(
          FULL_ACCESS,
          customer,
          state,
          1,
          session,
        );
        const one = (await migrator.query(bounded.text, bounded.values)).rows;
        assert.equal(one.length, 1);
        // An action without a coverage entry fails the write test for every row.
        const missingBulk = selectionTargetsSql(
          FULL_ACCESS,
          customer,
          state,
          100_001,
          {
            ...session,
            assetCoverage: session.assetCoverage.filter(
              (entry) => entry.action !== 'users:bulk-actions',
            ),
          },
        );
        const noBulk = (
          await migrator.query(missingBulk.text, missingBulk.values)
        ).rows;
        assert.deepEqual(
          noBulk.map((row) => row.user_id),
          ['k23-sel-1', 'k23-sel-2'],
        );
        assert.equal(
          noBulk.every((row) => row.outside_write_scope === true),
          true,
        );
        const missingWrite = selectionTargetsSql(
          FULL_ACCESS,
          customer,
          state,
          100_001,
          {
            ...session,
            assetCoverage: session.assetCoverage.filter(
              (entry) => entry.action !== 'users:write',
            ),
          },
        );
        const noWrite = (
          await migrator.query(missingWrite.text, missingWrite.values)
        ).rows;
        assert.equal(
          noWrite.every((row) => row.outside_write_scope === true),
          true,
        );
        await migrator.query(
          'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
          [customer, ids],
        );
      },
    );
  } finally {
    await migrator
      .query(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
        [customer, ['k23-sel-1', 'k23-sel-2', 'k23-sel-3']],
      )
      .catch(() => undefined);
    if (!hadSyncState)
      await migrator
        .query('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
          customer,
        ])
        .catch(() => undefined);
  }

  if (failures.length)
    throw new Error(
      `User attribute preview route checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
