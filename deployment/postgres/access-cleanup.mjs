/**
 * Shared test cleanup for access definition rows whose cascades from migration 039 became
 * `NO ACTION` in migration 070. Tests delete the children before their parents.
 *
 * `run` is a query function like `sql(text, values)` or a client with a `query` method.
 * Pass the ids the suite created. `ignoreErrors` keeps a teardown best-effort, as suites that
 * suppress failed deletes expect.
 */
export async function clearAccessRows(
  run,
  { principals = [], roles = [], collections = [], assignments = [] } = {},
  { ignoreErrors = false } = {},
) {
  const execute = async (text, values) => {
    try {
      if (typeof run === 'function') await run(text, values);
      else await run.query(text, values);
    } catch (error) {
      if (!ignoreErrors) throw error;
    }
  };

  if (principals.length || assignments.length) {
    await execute(
      'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[]) OR assignment_id=ANY($2::uuid[])',
      [principals, assignments],
    );
    await execute(
      'DELETE FROM cc.access_assignments WHERE principal_id=ANY($1::uuid[]) OR assignment_id=ANY($2::uuid[])',
      [principals, assignments],
    );
  }
  if (collections.length) {
    await execute(
      'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
    await execute(
      'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
      [collections],
    );
  }
  if (roles.length) {
    await execute(
      'DELETE FROM cc.access_role_actions WHERE role_id=ANY($1::uuid[])',
      [roles],
    );
    await execute('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
      roles,
    ]);
  }
}
