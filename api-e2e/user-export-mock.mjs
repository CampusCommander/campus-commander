import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * One user export on the full mock stack: the public origin, the built API, the real Kestra flow,
 * the real worker registration of `userExportJobTypes`, PostgreSQL, and the mock Google services.
 * Without the worker registration the flow answers an unknown job type and the job fails.
 */
export async function qualifyUserExportOnMock({
  migrator,
  customer,
  call,
  headers,
  session,
  groupRoleUserIds,
}) {
  await import('../libs/application-contracts/test-register.mjs');
  const {
    createCsvReader,
    jobListSchema,
    userExportFileName,
    userExportReceiptSchema,
  } = await import('../libs/application-contracts/src/index.ts');
  const results = [];

  /** Call one API route as the review administrator. The session renews first. */
  const api = async (method, path, { body, status = 200 } = {}) => {
    await session();
    const options = { method, headers: headers(), body, timeout: 40_000 };
    const answer = await call(path, options);
    assert.equal(answer.status, status, `${method} ${path}: ${answer.text}`);
    return answer;
  };
  const plainUsers = async (count) => {
    const { rows } = await migrator.query(
      `SELECT user_id, full_name FROM cc.users
        WHERE customer_id=$1 AND removed_at IS NULL AND NOT suspended
          AND NOT is_admin AND NOT is_delegated_admin AND user_id<>ALL($2)
        ORDER BY full_name ASC NULLS LAST, user_id ASC LIMIT $3`,
      [customer, groupRoleUserIds, count],
    );
    assert.equal(
      rows.length,
      count,
      `The mock stack holds ${count} plain users.`,
    );
    return rows;
  };
  const selected = await plainUsers(2);
  const key = { gridId: 'users', tabId: randomUUID() };
  await api('POST', '/api/users/selection/ops', {
    body: {
      ...key,
      ops: [{ op: 'select', ids: selected.map((user) => user.user_id) }],
    },
  });
  const created = userExportReceiptSchema.parse(
    JSON.parse(
      (
        await api('POST', '/api/users/exports', {
          body: {
            ...key,
            purpose: 'edit',
            sort: { field: 'fullName', direction: 'asc' },
            columns: [],
          },
          status: 201,
        })
      ).text,
    ),
  );
  assert.equal(created.rows, 2, JSON.stringify(created));
  assert.equal(created.omittedCount, 0, JSON.stringify(created));

  const deadline = Date.now() + 240_000;
  let job;
  for (;;) {
    await session();
    const list = jobListSchema.parse(
      JSON.parse(
        (
          await call(`/api/jobs?jobId=${created.displayId}&limit=1`, {
            headers: headers(),
          })
        ).text,
      ),
    );
    job = list.jobs[0];
    if (job?.finishedAt) break;
    assert.ok(
      Date.now() < deadline,
      `The user export job did not end: ${JSON.stringify(job ?? null)}`,
    );
    await delay(500);
  }
  assert.equal(job.status, 'completed', JSON.stringify(job));

  const download = await api(
    'GET',
    `/api/users/exports/${created.displayId}/file`,
  );
  assert.equal(
    download.headers['content-disposition'],
    `attachment; filename="${userExportFileName('edit', created.displayId)}"`,
  );
  assert.equal(download.headers['cache-control'], 'no-store');
  const reader = createCsvReader();
  const records = [...reader.push(download.text), ...reader.end()].map(
    ({ cells }) => cells,
  );
  const [header, ...rows] = records;
  assert.equal(header[0], 'User ID', JSON.stringify(header.slice(0, 6)));
  assert.ok(
    rows.length >= 2,
    `The file holds the selected users: ${rows.length}`,
  );
  assert.deepEqual(
    rows.slice(0, 2).map((cells) => cells[0]),
    selected.map((user) => `ID-${user.user_id}`),
    'The file holds the two selected users in the grid sort.',
  );
  assert.equal(rows.length, 2, `The file holds two rows: ${rows.length}`);
  results.push(
    'the user export an admin runs on the mock stack completes and its file holds the selected users: pass',
  );
  return results;
}
