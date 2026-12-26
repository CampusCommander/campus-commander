import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * The user export on the full mock stack: the public origin, the built API, the real Kestra flow,
 * the real worker registration of `userExportJobTypes`, PostgreSQL, and the mock Google services.
 * The administrator exports three users in an edit file and in a report file. Without the worker
 * registration the flow answers an unknown job type and both jobs fail.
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
    matchUserEditHeaders,
    userEditColumns,
    userEditUnguardCell,
    userExportFileName,
    userExportReceiptSchema,
    userReportHeaders,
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
      `SELECT user_id, full_name, primary_email FROM cc.users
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
  const ended = async (displayId) => {
    const deadline = Date.now() + 240_000;
    for (;;) {
      await session();
      const list = jobListSchema.parse(
        JSON.parse(
          (
            await call(`/api/jobs?jobId=${displayId}&limit=1`, {
              headers: headers(),
            })
          ).text,
        ),
      );
      const job = list.jobs[0];
      if (job?.finishedAt) return job;
      assert.ok(
        Date.now() < deadline,
        `The user export job did not end: ${JSON.stringify(job ?? null)}`,
      );
      await delay(500);
    }
  };
  const recordsOf = (text) => {
    const reader = createCsvReader();
    return [...reader.push(text), ...reader.end()].map(({ cells }) => cells);
  };
  const selected = await plainUsers(3);
  const key = { gridId: 'users', tabId: randomUUID() };
  await api('POST', '/api/users/selection/ops', {
    body: {
      ...key,
      ops: [{ op: 'select', ids: selected.map((user) => user.user_id) }],
    },
  });

  // 1. The edit file.
  const edit = userExportReceiptSchema.parse(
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
  assert.equal(edit.rows, 3, JSON.stringify(edit));
  assert.equal(edit.omittedCount, 0, JSON.stringify(edit));
  assert.equal((await ended(edit.displayId)).status, 'completed');
  const editFile = await api(
    'GET',
    `/api/users/exports/${edit.displayId}/file`,
  );
  assert.equal(
    editFile.headers['content-disposition'],
    `attachment; filename="${userExportFileName('edit', edit.displayId)}"`,
  );
  assert.equal(editFile.headers['cache-control'], 'no-store');
  const [editHeader, ...editRows] = recordsOf(editFile.text);
  const { categories } = JSON.parse(
    (await api('GET', '/api/users/attribute-categories')).text,
  );
  const match = matchUserEditHeaders(editHeader, userEditColumns(categories));
  assert.equal(match.ok, true, JSON.stringify(match));
  assert.deepEqual(
    editRows.map((cells) => cells[0]),
    selected.map((user) => `ID-${user.user_id}`),
    'The edit file holds the three selected users in the grid sort.',
  );
  assert.equal(editRows.length, 3, 'The edit file holds three rows.');
  results.push(
    'S5-B5 the user export an admin runs on the mock stack completes and its edit file matches the headers: pass',
  );

  // 2. The report file.
  const report = userExportReceiptSchema.parse(
    JSON.parse(
      (
        await api('POST', '/api/users/exports', {
          body: {
            ...key,
            purpose: 'report',
            sort: { field: 'fullName', direction: 'desc' },
            columns: ['fullName', 'primaryEmail', 'orgUnitPath'],
          },
          status: 201,
        })
      ).text,
    ),
  );
  assert.equal(report.rows, 3, JSON.stringify(report));
  assert.equal((await ended(report.displayId)).status, 'completed');
  const reportFile = await api(
    'GET',
    `/api/users/exports/${report.displayId}/file`,
  );
  assert.equal(
    reportFile.headers['content-disposition'],
    `attachment; filename="${userExportFileName('report', report.displayId)}"`,
  );
  const [reportHeader, ...reportRows] = recordsOf(reportFile.text);
  assert.deepEqual(
    reportHeader,
    userReportHeaders({
      columns: ['fullName', 'primaryEmail', 'orgUnitPath'],
      categories,
    }),
  );
  assert.deepEqual(
    reportRows.map((cells) => userEditUnguardCell(cells[1], 'text')),
    [...selected].reverse().map((user) => user.primary_email),
    'The report holds the three selected users in the descending grid sort.',
  );
  results.push(
    'S5-B5 the user export report an admin runs on the mock stack completes and holds the selected users: pass',
  );
  return results;
}
