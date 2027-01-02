import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { mockGoogle, mockToken } from './admin-sdk-mock-fixture.mjs';

const SCOPE = 'https://www.googleapis.com/auth/admin.directory.';
const READ_SCOPE = `${SCOPE}user.readonly`;
const WRITE_SCOPE = `${SCOPE}user`;
/** The attribute that the edits set and clear. */
const TARGET = 'StudentInfo.Homeroom';
/** A made-up User ID that no domain holds. */
const UNKNOWN = '999999999999999999999';
/** The count of the hang faults that count the write requests. */
const HANG = 1000;

/**
 * The Users S5 import on the full mock stack. Eight untouched students come from an edit export.
 * The file carries a status change, a move, an attribute change, all three, no change, an invalid
 * status, an unknown User ID, and a refused attribute clear. The test compares the validation,
 * the report, the rejected rows, the wrong phrase, the move after validation, Execute, its
 * repeat, the change job, the write count, the Google and cache values, and the log search.
 */
export async function qualifyUserImportOnMock({
  mock,
  migrator,
  customer,
  call,
  headers,
  session,
  control,
  containers,
  apiLog,
  groupRoleUserIds,
}) {
  await import('../libs/application-contracts/test-register.mjs');
  const C = await import('../libs/application-contracts/src/index.ts');
  const domain = `/domains/${mock.customerId}`;
  const results = [];

  const api = async (method, path, options = {}) => {
    const { status = 200, body, raw, contentType } = options;
    await session();
    const answer = await call(path, {
      method,
      headers: contentType
        ? { ...headers(), 'content-type': contentType }
        : headers(),
      body,
      raw,
      timeout: 40_000,
    });
    assert.equal(
      answer.status,
      status,
      `${method} ${path} answered ${answer.status}.`,
    );
    return answer;
  };
  const json = async (method, path, options) =>
    JSON.parse((await api(method, path, options)).text);
  /** Wait for the end of the job of one display ID. */
  const ended = async (displayId, label) => {
    for (let turn = 0; ; turn += 1) {
      const [job] = C.jobListSchema.parse(
        await json('GET', `/api/jobs?jobId=${displayId}&limit=1`),
      ).jobs;
      if (job?.finishedAt) return job;
      assert.ok(turn < 480, `${label} did not end.`);
      await delay(500);
    }
  };
  const directory = async (method, userId, scope, body, query = '') => {
    const answer = await mockGoogle({
      mock,
      host: 'admin.googleapis.com',
      path: `/admin/directory/v1/users/${encodeURIComponent(userId)}${query}`,
      method,
      token: await mockToken(mock, scope),
      body,
    });
    assert.equal(
      answer.status,
      200,
      `The mock Google ${method} answered ${answer.status}.`,
    );
    return JSON.parse(answer.text);
  };
  // A basic user read omits the custom values. The full projection returns them.
  const googleUser = (userId) =>
    directory('GET', userId, READ_SCOPE, undefined, '?projection=full');
  const mockMove = (userId, orgUnitPath) =>
    directory('PATCH', userId, WRITE_SCOPE, { orgUnitPath });
  const cachedUser = async (userId) =>
    (await json('GET', `/api/users/${encodeURIComponent(userId)}`)).user;
  const changeJobs = async () => {
    const sql = `SELECT count(*)::int AS n FROM cc.jobs
      WHERE customer_id=$1 AND type='userImportApply'`;
    return (await migrator.query(sql, [customer])).rows[0].n;
  };
  const homeroomOf = (user) =>
    String(user.custom_schemas?.StudentInfo?.Homeroom ?? '');
  const readCsv = (text) => {
    const reader = C.createCsvReader();
    return [...reader.push(text), ...reader.end()];
  };
  const userNumberOf = (entry) => entry.row - 1;
  const expectChanges = (actual, wanted, number, place) => {
    assert.equal(
      actual.length,
      wanted.length,
      `Field changes count of user ${number} in the ${place} differs.`,
    );
    wanted.forEach((change, changeIndex) => {
      const got = actual[changeIndex] ?? {};
      assert.equal(
        Object.keys(got).length,
        Object.keys(change).length,
        `Field count of change ${changeIndex + 1} of user ${number} in the ${place} differs.`,
      );
      for (const [field, value] of Object.entries(change))
        assert.ok(
          got[field] === value,
          `Field ${field} of change ${changeIndex + 1} of user ${number} in the ${place} differs.`,
        );
    });
  };

  // Earlier checks change users at both ends of the ID order and the grade 6 to 8 rows.
  // The eight users come from the middle of the other plain students.
  const { rows: chosen } = await migrator.query(
    `SELECT user_id, full_name, primary_email, org_unit_path, custom_schemas
       FROM cc.users
      WHERE customer_id=$1 AND removed_at IS NULL AND NOT suspended
        AND NOT archived AND NOT is_admin AND NOT is_delegated_admin
        AND user_id<>ALL($2)
        AND custom_schemas #>> '{StudentInfo,Homeroom}' IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM unnest(cc.user_attribute_numbers(
            custom_schemas #> '{StudentInfo,GradeLevel}'::text[])) n
          WHERE n BETWEEN 6 AND 8)
      ORDER BY user_id ASC OFFSET 100 LIMIT 8`,
    [customer, groupRoleUserIds],
  );
  assert.equal(chosen.length, 8, 'Eight untouched plain students exist.');
  assert.equal(new Set(chosen.map((user) => user.user_id)).size, 8);
  const { rows: units } = await migrator.query(
    `SELECT org_unit_path FROM cc.org_units
      WHERE customer_id=$1 AND removed_at IS NULL ORDER BY org_unit_path`,
    [customer],
  );
  const unitPaths = units.map((row) => row.org_unit_path);
  /** A unit path that differs from the user and each path in `avoid`. */
  const unitFor = (user, avoid = []) => {
    const taken = [user.org_unit_path, ...avoid].map((path) =>
      path.trim().toLowerCase(),
    );
    return unitPaths.find(
      (path) => path !== '/' && !taken.includes(path.trim().toLowerCase()),
    );
  };

  // 1. Export the eight users as an edit file.
  const selection = { gridId: 'users', tabId: randomUUID() };
  const ids = chosen.map((user) => user.user_id);
  await api('POST', '/api/users/selection/ops', {
    body: { ...selection, ops: [{ op: 'select', ids }] },
  });
  const edit = C.userExportReceiptSchema.parse(
    await json('POST', '/api/users/exports', {
      body: {
        ...selection,
        purpose: 'edit',
        sort: { field: 'fullName', direction: 'asc' },
        columns: [],
      },
      status: 201,
    }),
  );
  assert.deepEqual([edit.rows, edit.omittedCount], [8, 0]);
  assert.equal(
    (await ended(edit.displayId, 'The user export job')).status,
    'completed',
  );
  const exportFile = await api(
    'GET',
    `/api/users/exports/${edit.displayId}/file`,
  );
  assert.equal(
    exportFile.headers['content-disposition'],
    `attachment; filename="${C.userExportFileName('edit', edit.displayId)}"`,
  );
  const { categories } = await json('GET', '/api/users/attribute-categories');
  const columns = C.userEditColumns(categories);
  const kinds = new Map(columns.map(({ key, kind }) => [key, kind]));
  const [header, ...fileRows] = readCsv(exportFile.text);
  assert.equal(fileRows.length, 8, 'The edit file holds eight rows.');
  const matched = C.matchUserEditHeaders(header.cells, columns);
  assert.equal(
    matched.ok,
    true,
    'The edit file headers do not match the edit columns.',
  );
  const fixed = new Map(
    matched.match.columns.map(({ key, index }) => [key, index]),
  );
  const col = (key) => fixed.get(key);
  const homeroom = new Map(
    matched.match.attributes.map(({ key, index }) => [key, index]),
  ).get(TARGET);
  assert.ok(Number.isInteger(homeroom), 'The file holds the Homeroom column.');
  const keyAt = new Array(header.cells.length);
  for (const { key, index } of [
    ...matched.match.columns,
    ...matched.match.attributes,
  ])
    keyAt[index] = key;
  const kindAt = keyAt.map((key) => kinds.get(key) ?? 'text');
  const rows = fileRows.map((record) => ({
    row: record.row,
    cells: record.cells.map((cell, index) =>
      C.userEditUnguardCell(cell, kindAt[index]),
    ),
  }));
  const userIdOf = (entry) => {
    const answer = C.userEditUserIdAnswer(entry.cells[col('userId')]);
    assert.equal(
      answer.answer,
      'user',
      `Field userId of user ${userNumberOf(entry)} in the edit file is malformed.`,
    );
    return answer.userId;
  };
  const recordById = new Map(rows.map((entry) => [userIdOf(entry), entry]));
  const byUser = chosen.map((user) => ({
    user,
    entry: recordById.get(user.user_id),
  }));
  assert.equal(
    recordById.size,
    ids.length,
    'The edit file holds one row per chosen user.',
  );
  byUser.forEach((item, index) =>
    assert.ok(
      item.entry !== undefined,
      `Field userId of user ${index + 1} in the edit file is missing.`,
    ),
  );
  const [uStatus, uMove, uAttr, uAll, uSame, uBad, uUnknown, uClear] = byUser;
  const movePath = unitFor(uMove.user);
  const allPath = unitFor(uAll.user);
  const latePath = unitFor(uAll.user, [allPath]);
  assert.ok(movePath && allPath && latePath, 'The stack holds three units.');
  const tag = () => randomUUID().replaceAll('-', '').slice(0, 12);
  const attrA = `CCQ2A${tag()}`;
  const attrB = `CCQ2B${tag()}`;
  uStatus.entry.cells[col('newStatus')] = 'SUSPENDED';
  uMove.entry.cells[col('orgUnitPath')] = movePath;
  uAttr.entry.cells[homeroom] = attrA;
  uAll.entry.cells[col('newStatus')] = 'SUSPENDED';
  uAll.entry.cells[col('orgUnitPath')] = allPath;
  uAll.entry.cells[homeroom] = attrB;
  uBad.entry.cells[col('newStatus')] = 'PAUSED';
  uUnknown.entry.cells[col('userId')] = C.userEditUserIdCell(UNKNOWN);
  uClear.entry.cells[homeroom] = '[clear]';
  // A row whose checksum no longer matches its cells is compared. The edited rows keep
  // the exported checksum, so the checksum filter marks each one as changed.
  const writer = C.createCsvWriter();
  const uploadText =
    writer.start() +
    writer.row(header.cells) +
    rows.map((entry) => writer.row(entry.cells)).join('');

  // 2. Upload in the checksum mode and wait for the validation.
  const upload = C.userImportReceiptSchema.parse(
    await json(
      'POST',
      '/api/users/imports?mode=sync-changes&name=users-import.csv',
      {
        raw: uploadText,
        contentType: 'text/csv',
        status: 201,
      },
    ),
  );
  assert.ok(
    upload.mode === 'sync-changes',
    'Field mode of the upload answer differs.',
  );
  assert.ok(
    upload.name === 'users-import.csv',
    'Field name of the upload answer differs.',
  );
  assert.ok(
    upload.sizeBytes === Buffer.byteLength(uploadText),
    'Field sizeBytes of the upload answer differs.',
  );
  const validationJob = await ended(upload.displayId, 'The validation');
  assert.equal(validationJob.status, 'completed');
  const displayId = upload.displayId;
  const imp = `/api/users/imports/${displayId}`;
  const reportPath = `${imp}/report`;
  const proposed = C.userImportReportSchema.parse(
    await json('GET', `${reportPath}?view=proposed&page=0`),
  );
  assert.deepEqual(proposed.counts, {
    rows: 8,
    unchanged: 1,
    noChangeNeeded: 0,
    proposed: 5,
    rejected: 2,
  });
  const s = proposed.summary;
  assert.deepEqual(
    [
      s.changes,
      s.attributeChanges,
      s.attributeUsers,
      s.moves,
      s.suspensions,
      s.reactivations,
    ],
    [7, 3, 3, 2, 2, 0],
  );
  assert.equal(
    s.suspendedNames.length,
    2,
    'Field suspendedNames holds another count.',
  );
  assert.ok(
    s.suspendedNames.includes(uStatus.user.full_name),
    `Field suspendedNames of user ${userNumberOf(uStatus.entry)} differs.`,
  );
  assert.ok(
    s.suspendedNames.includes(uAll.user.full_name),
    `Field suspendedNames of user ${userNumberOf(uAll.entry)} differs.`,
  );
  const plan = proposed.plan;
  assert.ok(plan, 'The validation opens a plan.');
  assert.equal(plan.state, 'open');
  assert.deepEqual([proposed.pageCount, proposed.total], [1, 7]);
  const statusChange = {
    type: 'status',
    currentValue: 'active',
    newValue: 'suspended',
  };
  const moveChange = (user, path) => ({
    type: 'org-unit',
    currentValue: user.org_unit_path,
    newValue: path,
  });
  const attrChange = (user, newValue) => ({
    type: 'attribute',
    attribute: `attr:${TARGET}`,
    label: 'Homeroom',
    currentValue: homeroomOf(user),
    newValue,
  });
  const allChanges = [
    statusChange,
    moveChange(uAll.user, allPath),
    attrChange(uAll.user, attrB),
  ];
  const expected = new Map([
    [uStatus.user.user_id, [statusChange]],
    [uMove.user.user_id, [moveChange(uMove.user, movePath)]],
    [uAttr.user.user_id, [attrChange(uAttr.user, attrA)]],
    [uAll.user.user_id, allChanges],
    [uClear.user.user_id, [attrChange(uClear.user, null)]],
  ]);
  const proposedBy = new Map(proposed.rows.map((row) => [row.userId, row]));
  const entryOf = new Map(byUser.map((u) => [u.user.user_id, u.entry]));
  assert.equal(
    proposedBy.size,
    expected.size,
    'The proposed view holds another user count.',
  );
  for (const [userId, changes] of expected) {
    const entry = entryOf.get(userId);
    const row = proposedBy.get(userId);
    const number = userNumberOf(entry);
    assert.ok(
      row !== undefined,
      `Field rows is missing user ${number} in the proposed view.`,
    );
    assert.ok(
      row.row === entry.row,
      `Field row of user ${number} in the proposed view differs.`,
    );
    expectChanges(row.changes, changes, number, 'proposed view');
  }

  // The rejected view and file hold the two rejected rows alone.
  const rejectedView = C.userImportReportSchema.parse(
    await json('GET', `${reportPath}?view=rejected&page=0`),
  );
  assert.equal(rejectedView.total, 2);
  const badReason = C.userEditNewStatusAnswer('PAUSED').reason;
  const unknownReason = C.USER_IMPORT_REJECTION_TEXTS['user-unknown'];
  const rejectedBy = new Map(rejectedView.rows.map((row) => [row.userId, row]));
  assert.equal(
    rejectedBy.size,
    2,
    'The rejected view holds another user count.',
  );
  assert.ok(
    rejectedBy.has(uBad.user.user_id),
    `Field rows is missing user ${userNumberOf(uBad.entry)} in the rejected view.`,
  );
  assert.ok(
    rejectedBy.has(UNKNOWN),
    'Field rows is missing the unknown ID in the rejected view.',
  );
  const expectRejected = (rowKey, item, reason) => {
    const number = userNumberOf(item.entry);
    const row = rejectedBy.get(rowKey);
    assert.ok(
      row !== undefined,
      `Field rows is missing user ${number} in the rejected view.`,
    );
    assert.ok(
      row.row === item.entry.row,
      `Field row of user ${number} in the rejected view differs.`,
    );
    assert.ok(
      row.userName === item.entry.cells[col('name')],
      `Field userName of user ${number} in the rejected view differs.`,
    );
    assert.ok(
      row.primaryEmail === item.entry.cells[col('primaryEmail')],
      `Field primaryEmail of user ${number} in the rejected view differs.`,
    );
    assert.equal(
      row.reasons.length,
      1,
      `Field reasons count of user ${number} in the rejected view differs.`,
    );
    const got = row.reasons[0] ?? {};
    assert.equal(
      Object.keys(got).length,
      Object.keys(reason).length,
      `Field reason keys of user ${number} in the rejected view differ.`,
    );
    for (const [field, value] of Object.entries(reason))
      assert.ok(
        got[field] === value,
        `Field ${field} of user ${number} in the rejected view differs.`,
      );
  };
  expectRejected(uBad.user.user_id, uBad, {
    code: 'status-invalid',
    column: 'New status',
    submittedValue: 'PAUSED',
    text: badReason,
  });
  expectRejected(UNKNOWN, uUnknown, {
    code: 'user-unknown',
    column: 'User ID',
    submittedValue: `ID-${UNKNOWN}`,
    text: unknownReason,
  });
  const rejectedFile = await api('GET', `${imp}/rejected`);
  assert.equal(
    rejectedFile.headers['content-disposition'],
    `attachment; filename="user-import-${displayId}-rejected.csv"`,
  );
  const rejectedRecords = readCsv(rejectedFile.text);
  assert.equal(rejectedRecords.length, 3, 'The rejected file holds two rows.');
  const rejectedHeader = rejectedRecords[0].cells;
  const expectedHeader = C.userEditHeaders(categories, ['Row', 'Reason']);
  assert.equal(
    rejectedHeader.length,
    expectedHeader.length,
    'The rejected file header holds another column count.',
  );
  expectedHeader.forEach((want, index) =>
    assert.ok(
      rejectedHeader[index] === want,
      `Field header column ${index + 1} of the rejected file differs.`,
    ),
  );
  const rejectedKinds = [...kindAt, 'text', 'text'];
  const rejectedFields = [...keyAt, 'Row', 'Reason'];
  const rejectedEntries =
    uUnknown.entry.row < uBad.entry.row ? [uUnknown, uBad] : [uBad, uUnknown];
  rejectedEntries.forEach((item, offset) => {
    const record = rejectedRecords[offset + 1];
    const cells = record.cells.map((cell, index) =>
      C.userEditUnguardCell(cell, rejectedKinds[index]),
    );
    const expectedCells = [
      ...item.entry.cells,
      String(item.entry.row),
      item === uBad ? badReason : unknownReason,
    ];
    const number = userNumberOf(item.entry);
    assert.equal(
      cells.length,
      expectedCells.length,
      `Field count of user ${number} in the rejected file differs.`,
    );
    expectedCells.forEach((want, index) =>
      assert.ok(
        cells[index] === want,
        `Field ${rejectedFields[index] ?? index + 1} of user ${number} in the rejected file differs.`,
      ),
    );
  });
  results.push(
    'S5-Q2 the eight-row import validates to counts 8/1/0/5/2 and the rejected file holds the two rejected rows: pass',
  );

  // 3. A wrong phrase answers 422 and starts no change job.
  const jobsBefore = await changeJobs();
  const body = {
    planId: plan.planId,
    planRevision: plan.revision,
    typedPhrase: 'WRONG PHRASE',
  };
  const wrong = await api('POST', `${imp}/execute`, { body, status: 422 });
  assert.ok(
    JSON.parse(wrong.text).reason === 'phrase-mismatch',
    'The wrong phrase answer names another reason.',
  );
  assert.equal(
    await changeJobs(),
    jobsBefore,
    'The wrong phrase starts no job.',
  );

  // 4. Move one planned user in the mock and refresh it in the product before Execute.
  await mockMove(uAll.user.user_id, latePath);
  const refreshKey = { gridId: 'users', tabId: randomUUID() };
  await api('POST', '/api/users/selection/ops', {
    body: { ...refreshKey, ops: [{ op: 'select', ids: [uAll.user.user_id] }] },
  });
  const refresh = (
    await json('POST', '/api/users/selection/refresh', {
      body: refreshKey,
      status: 201,
    })
  ).refresh;
  assert.equal(refresh.selected, 1);
  assert.ok(refresh.jobId, 'The moved user starts one refresh job.');
  const refreshDeadline = Date.now() + 120_000;
  let refreshJob;
  for (;;) {
    const listed = C.jobListSchema.parse(
      await json('GET', '/api/jobs?action=refresh-inventory&limit=100'),
    );
    refreshJob = listed.jobs.find((entry) => entry.jobId === refresh.jobId);
    if (refreshJob?.finishedAt) break;
    assert.ok(Date.now() < refreshDeadline, 'The refresh job did not end.');
    await delay(500);
  }
  assert.equal(
    refreshJob.status,
    'completed',
    'The refresh job did not complete.',
  );
  assert.ok(
    (await cachedUser(uAll.user.user_id)).orgUnitPath === latePath,
    `Field orgUnitPath of user ${userNumberOf(uAll.entry)} in the cache differs.`,
  );

  // 5. Execute with the phrase and repeat the same call. The hang faults count the writes.
  let faults;
  const addFault = (rule) =>
    control(`${domain}/faults`, { method: 'POST', body: rule });
  const hangFault = (m, c) =>
    addFault({ kind: 'hang', method: m, ms: 1, count: c });
  try {
    const { id: hangPatch } = await hangFault('directory.users.patch', HANG);
    const { id: hangPut } = await hangFault('directory.users.update', HANG);
    const { id: refusePut } = await addFault({
      kind: 'status',
      method: 'directory.users.update',
      status: 403,
      reason: 'forbidden',
      count: 1,
    });
    const phraseBody = { ...body, typedPhrase: C.USER_IMPORT_CONFIRM_PHRASE };
    const executed = C.userImportExecuteAnswerSchema.parse(
      await json('POST', `${imp}/execute`, { body: phraseBody }),
    );
    const { receipt } = executed;
    assert.equal(executed.plan.state, 'executed');
    assert.deepEqual(
      [receipt.action, receipt.status, receipt.userCount, executed.notRunCount],
      ['apply-user-import', 'accepted', 4, 1],
    );
    assert.match(receipt.displayId, /^CHG-/);
    assert.equal(await changeJobs(), jobsBefore + 1, 'Execute starts one job.');
    const again = C.userImportExecuteAnswerSchema.parse(
      await json('POST', `${imp}/execute`, { body: phraseBody }),
    );
    assert.deepEqual(again, executed, 'The repeat answers the same receipt.');
    assert.equal(
      await changeJobs(),
      jobsBefore + 1,
      'The repeat starts no job.',
    );

    // 6 and 7. Compare each outcome with the plan.
    const changeJob = await ended(receipt.displayId, 'The change job');
    assert.equal(changeJob.status, 'completed-with-errors');
    const rowsPath = `/api/jobs/${receipt.displayId}/user-import-rows?view=all&page=0`;
    const outcomes = C.userImportChangeRowsPageSchema.parse(
      await json('GET', rowsPath),
    );
    const totals = Object.assign(
      { all: 4, succeeded: 3, failed: 1 },
      { unknown: 0, skipped: 0, cancelled: 0, pending: 0 },
    );
    assert.deepEqual(outcomes.totals, { users: totals, changes: totals });
    assert.equal(outcomes.total, 4);
    const changeBy = new Map(outcomes.rows.map((row) => [row.userId, row]));
    const changedItems = [uStatus, uMove, uAttr, uClear];
    assert.equal(
      changeBy.size,
      changedItems.length,
      'The change rows hold another user count.',
    );
    const refusedText = C.userAccountFailureText('permission-denied');
    const ok = ['succeeded', null];
    const expectedOutcomes = new Map([
      [uStatus, ok],
      [uMove, ok],
      [uAttr, ok],
      [uClear, ['failed', refusedText]],
    ]);
    for (const [item, outcome] of expectedOutcomes) {
      const number = userNumberOf(item.entry);
      const row = changeBy.get(item.user.user_id);
      assert.ok(
        row !== undefined,
        `Field rows is missing user ${number} in the change rows.`,
      );
      assert.ok(
        row.outcome === outcome[0],
        `Field outcome of user ${number} in the change rows differs.`,
      );
      assert.ok(
        row.failureText === outcome[1],
        `Field failureText of user ${number} in the change rows differs.`,
      );
      expectChanges(
        row.changes,
        expected.get(item.user.user_id),
        number,
        'change rows',
      );
    }
    const notRun = C.userImportReportSchema.parse(
      await json('GET', `${reportPath}?view=not-run&page=0`),
    );
    assert.equal(notRun.total, 1);
    assert.equal(notRun.rows.length, 1);
    assert.ok(
      notRun.rows[0].userId === uAll.user.user_id,
      `Field userId of user ${userNumberOf(uAll.entry)} in the not-run view differs.`,
    );
    assert.ok(
      notRun.rows[0].row === uAll.entry.row,
      `Field row of user ${userNumberOf(uAll.entry)} in the not-run view differs.`,
    );
    assert.ok(
      notRun.rows[0].notRun?.reason === 'changed-after-validation',
      `Field notRun reason of user ${userNumberOf(uAll.entry)} in the not-run view differs.`,
    );
    expectChanges(
      notRun.rows[0].changes,
      expected.get(uAll.user.user_id),
      userNumberOf(uAll.entry),
      'not-run view',
    );

    // The fault counter counts one PATCH for each of three running users, one PUT for the
    // cleared user, and no write for the other four users.
    // The stock mock matches faults by route method only, so these counters prove the PATCH
    // and PUT attempt totals but cannot attribute an attempt to a user. The final mock and
    // cache reads below prove which users changed; no counter proves one attempt per recipient.
    faults = await control(`${domain}/faults`);
    const remaining = (id) =>
      faults.filter((fault) => fault.id === id).map((fault) => fault.remaining);
    assert.deepEqual(remaining(hangPatch), [HANG - 3], 'Three PATCH writes.');
    assert.deepEqual(remaining(hangPut), [HANG - 1], 'One PUT write.');
    assert.deepEqual(remaining(refusePut), [0], 'The refusal fired once.');

    // Read each user from the mock and the cache. The status, the unit, and the attribute agree.
    const state = (user) => ({
      suspended: user.suspended === true,
      orgUnitPath: user.orgUnitPath,
      homeroom: String(user.customSchemas?.StudentInfo?.Homeroom ?? ''),
    });
    const expectUser = async (item, want) => {
      const number = userNumberOf(item.entry);
      const userId = item.user.user_id;
      const inMock = state(await googleUser(userId));
      const inCache = state(await cachedUser(userId));
      for (const [field, value] of Object.entries(want)) {
        assert.ok(
          inMock[field] === value,
          `Field ${field} of user ${number} in the mock differs.`,
        );
        assert.ok(
          inCache[field] === value,
          `Field ${field} of user ${number} in the cache differs.`,
        );
      }
    };
    const own = (entry) => entry.user.org_unit_path;
    const old = (entry) => homeroomOf(entry.user);
    const want = (entry, change) => ({
      suspended: false,
      orgUnitPath: own(entry),
      homeroom: old(entry),
      ...change,
    });
    const checks = [
      [uStatus, { suspended: true }],
      [uMove, { orgUnitPath: movePath }],
      [uAttr, { homeroom: attrA }],
      [uAll, { orgUnitPath: latePath }],
      [uSame, {}],
      [uBad, {}],
      [uUnknown, {}],
      [uClear, {}],
    ];
    for (const [entry, change] of checks)
      await expectUser(entry, want(entry, change));
    results.push(
      'S5-Q2 Execute writes three users and refuses one, the moved user does not run, and the mock and cache match the plan: pass',
    );
  } finally {
    await control(`${domain}/faults`, { method: 'DELETE' });
  }

  // 8. Search the API output and each container log once for names, emails, and new values.
  const markers = [
    ...new Set([
      ...chosen.flatMap((u) => [u.full_name, u.primary_email]),
      attrA,
      attrB,
    ]),
  ].filter((text) => typeof text === 'string' && text.length > 0);
  assert.equal(
    markers.length,
    18,
    'The markers hold eight names, eight emails, two values.',
  );
  const runDocker = promisify(execFile);
  const sources = [['apiLog', String(apiLog())]];
  for (const [name, container] of Object.entries(containers())) {
    try {
      const answer = await runDocker('docker', ['logs', container], {
        encoding: 'utf8',
        maxBuffer: 2 ** 28,
        timeout: 120_000,
      });
      sources.push([`container ${name}`, `${answer.stdout}${answer.stderr}`]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`The log source ${name} could not be read: ${detail}.`);
    }
  }
  for (const [name, text] of sources) {
    const lines = text.split('\n').filter((line) => line.length > 0).length;
    assert.ok(lines > 0, `The log source ${name} has ${lines} lines.`);
    const hits = markers.filter((marker) => text.includes(marker)).length;
    assert.equal(
      hits,
      0,
      `The log source ${name} holds ${hits} of ${markers.length} markers.`,
    );
  }
  results.push(
    `${sources.length} log sources hold lines and none holds a name, an email, or a new attribute value of the eight users: pass`,
  );
  return results;
}
