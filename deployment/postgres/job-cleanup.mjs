/**
 * Shared test cleanup for job rows whose record-child cascades from migrations 040 to 058
 * became `NO ACTION` in migration 071. Tests delete the children before their parents.
 *
 * `run` is a query function like `sql(text, values)` or a client with a `query` method.
 * `where` is the predicate of `cc.jobs j`; `values` holds its parameters. Pass the ids the
 * suite created as a predicate, for example `'job_id=$1'` and `[jobId]`.
 */
export async function clearJobs(run, where, values = []) {
  const execute = async (text, params) => {
    if (typeof run === 'function') return run(text, params);
    return run.query(text, params);
  };

  const selected = await execute(
    `SELECT j.job_id FROM cc.jobs j WHERE ${where}`,
    values,
  );
  const rows = Array.isArray(selected) ? selected : (selected.rows ?? []);
  const ids = rows.map((row) => row.job_id);
  if (ids.length === 0) return;

  await execute(
    `DELETE FROM cc.job_execution_batches
      WHERE execution_id IN (SELECT execution_id FROM cc.job_executions WHERE job_id=ANY($1::uuid[]))`,
    [ids],
  );
  await execute(
    `DELETE FROM cc.job_execution_slices
      WHERE execution_id IN (SELECT execution_id FROM cc.job_executions WHERE job_id=ANY($1::uuid[]))`,
    [ids],
  );
  await execute(
    `DELETE FROM cc.job_execution_steps
      WHERE execution_id IN (SELECT execution_id FROM cc.job_executions WHERE job_id=ANY($1::uuid[]))`,
    [ids],
  );
  await execute('DELETE FROM cc.job_executions WHERE job_id=ANY($1::uuid[])', [
    ids,
  ]);
  await execute(
    `DELETE FROM cc.job_schedule_skips
      WHERE schedule_id IN (SELECT schedule_id FROM cc.job_schedules WHERE job_id=ANY($1::uuid[]))`,
    [ids],
  );
  await execute('DELETE FROM cc.job_schedules WHERE job_id=ANY($1::uuid[])', [
    ids,
  ]);
  await execute(
    'DELETE FROM cc.org_unit_sync_applies WHERE job_id=ANY($1::uuid[])',
    [ids],
  );
  await execute(
    'DELETE FROM cc.user_schema_sync_applies WHERE job_id=ANY($1::uuid[])',
    [ids],
  );
  await execute(
    `DELETE FROM cc.import_plans
      WHERE job_id=ANY($1::uuid[]) OR apply_job_id=ANY($1::uuid[])`,
    [ids],
  );
  await execute('DELETE FROM cc.jobs WHERE job_id=ANY($1::uuid[])', [ids]);
}
