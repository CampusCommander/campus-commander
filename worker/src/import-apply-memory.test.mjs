/**
 * The memory of a running import and of a held batch overlap (card t_b3b7e9d9). Four real
 * `updateApiData` calls of one `userImportApply` execution hold at `writeImports` while the
 * `finalize` of another import runs. The worker container has 768 MiB (R89); this committed case
 * keeps the tighter 256 MB heap flags of the former 512 MiB container. The job files use made-up
 * users with `example.org` addresses, and Google is a double.
 */
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, test } from 'node:test';
import {
  megabyte,
  prepareCase,
  runChild,
} from './import-apply-memory.case.mjs';
import { USER_IMPORT_EXECUTE_LIMITS } from '@campus/application-contracts';

const locations = [];
const prepare = async (users, changes, nonAscii = false) => {
  const prepared = await prepareCase(users, changes, nonAscii);
  locations.push(prepared.location);
  return prepared;
};
after(async () => {
  for (const location of locations)
    await rm(location, { recursive: true, force: true });
});

test('import-apply-memory: the child has the heap of the worker container', async () => {
  const prepared = await prepare(2_000, 1);
  const { status, report, stderr, stdout } = runChild(prepared);
  assert.equal(status, 0, `${stderr}\n${stdout.slice(-2_000)}`);
  assert.equal(Math.round(report.heapLimit / megabyte), 259);
});

/**
 * The largest case of the security review table that failed at the base. The one run also
 * guards the held batch call against keeping the item list of the job file.
 */
test('import-apply-memory: four held updateApiData calls beside a finalize hold 50,000 x 3 users', async () => {
  const prepared = await prepare(50_000, 3);
  const { status, report, stderr, failure } = runChild(prepared);
  assert.equal(status, 0, failure ?? stderr.slice(-2_000));
  assert.equal(report.finalizeAnswer?.status, 'completed');
  assert.equal(report.finalizeAnswer?.successCount, 50_000);
  assert.equal(report.finalizeAnswer?.failureCount, 0);
  assert.deepEqual(
    report.batchAnswers,
    [
      { outcome: 'succeeded', successCount: 0, failureCount: 500 },
      { outcome: 'succeeded', successCount: 0, failureCount: 500 },
      { outcome: 'succeeded', successCount: 0, failureCount: 500 },
      { outcome: 'succeeded', successCount: 0, failureCount: 500 },
    ],
    JSON.stringify(report),
  );
  assert.equal(report.writes, 2_000, JSON.stringify(report));
  assert.equal(report.distinctWrites, 2_000);
  assert.deepEqual(report.resultChecks, [
    { batch: 0, success: 0, failure: 500 },
    { batch: 1, success: 0, failure: 500 },
    { batch: 2, success: 0, failure: 500 },
    { batch: 3, success: 0, failure: 500 },
  ]);
  assert.deepEqual(report.finalized, {
    status: 'completed',
    success: 50_000,
    failure: 0,
  });
  // With the item list held four times beside finalize, peak heap rises above 250 MiB.
  assert.ok(
    report.peakHeap < 230 * megabyte,
    `peak heap ${report.peakHeap} bytes`,
  );
});

test('S5-B8 import-apply-memory: 50,000 users with 5 changes and a character above U+00FF beside the finalize', async () => {
  const users = USER_IMPORT_EXECUTE_LIMITS.users;
  const changes = USER_IMPORT_EXECUTE_LIMITS.changes / users;
  assert.equal(changes, 5);
  const prepared = await prepare(users, changes, true);
  assert.equal(prepared.users, USER_IMPORT_EXECUTE_LIMITS.users);
  assert.equal(prepared.changes, 5);
  assert.equal(
    prepared.users * prepared.changes,
    USER_IMPORT_EXECUTE_LIMITS.changes,
  );
  const { status, report, stderr, failure } = runChild(prepared);
  assert.equal(status, 0, failure ?? stderr.slice(-2_000));
  assert.equal(report.finalizeAnswer?.status, 'completed');
  assert.equal(report.finalizeAnswer?.successCount, 50_000);
  assert.equal(report.finalizeAnswer?.failureCount, 0);
  assert.ok(
    report.peakHeap < 230 * megabyte,
    `peak heap ${report.peakHeap} bytes`,
  );
});
