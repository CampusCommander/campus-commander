import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  USER_PREVIEW_FILE_MAX_BYTES,
  UserPreviewFileExistsError,
  UserPreviewFiles,
} from './user-preview-files.ts';

/**
 * The write-once preview file store of eng-lead Ruling 7 (slice 8a A7). PostgreSQL holds no
 * preview row. Every path comes from a validated UUID and a known file name.
 */

async function root() {
  const folder = await mkdtemp(join(tmpdir(), 'cc-preview-files-'));
  // mkdtemp makes 0700, which the store accepts.
  return folder;
}

const planId = '11111111-1111-4111-8111-111111111111';

test('the store writes one summary once and reads it back', async () => {
  const location = await root();
  const store = new UserPreviewFiles(location);
  const summary = {
    planId,
    kind: 'create-category',
    counts: { categories: 1 },
  };
  await store.writePlan(planId, summary);
  assert.deepEqual(await store.readPlan(planId), summary);
  assert.equal(
    await store.readPlan('22222222-2222-4222-8222-222222222222'),
    null,
  );
  await assert.rejects(
    () => store.writePlan(planId, { ...summary, second: true }),
    (error) => error instanceof UserPreviewFileExistsError,
  );
  assert.deepEqual(await store.readPlan(planId), summary, 'no overwrite');
});

test('the store creates the two folders on the first use and leaves no staging file', async () => {
  const location = await root();
  const store = new UserPreviewFiles(location);
  await store.writeSummary(planId, { planId });
  await store.writeTargets(planId, 0, [{ id: 'a' }]);
  await store.writeTargets(planId, 1, [{ id: 'b' }]);
  assert.deepEqual(await store.readTargets(planId, 0), [{ id: 'a' }]);
  assert.deepEqual(await store.readTargets(planId, 1), [{ id: 'b' }]);
  assert.equal(await store.readTargets(planId, 2), null);
  assert.deepEqual(
    (await readdir(join(location, 'preview-staging'))).length,
    0,
  );
  assert.deepEqual(await readdir(join(location, 'previews')), [planId]);
});

test('a path comes from a UUID only and a name is one of the known files', async () => {
  const store = new UserPreviewFiles(await root());
  await assert.rejects(() => store.readPlan('../other'), /UUID/);
  await assert.rejects(() => store.writePlan('not-a-uuid', {}), /UUID/);
  await assert.rejects(() => store.readJson(planId, '../summary.json'), /name/);
  await assert.rejects(() => store.writeJson(planId, 'other.json', {}), /name/);
  await assert.rejects(() => store.writeTargets(planId, -1, {}), /ordinal/);
  assert.equal(
    UserPreviewFiles.summaryPath(planId),
    `previews/${planId}/summary.json`,
  );
  assert.equal(
    UserPreviewFiles.targetsPath(planId, 12),
    `previews/${planId}/targets12.json`,
  );
});

test('a file over the cap is refused and leaves no file behind', async () => {
  const location = await root();
  const store = new UserPreviewFiles(location);
  const big = { value: 'x'.repeat(USER_PREVIEW_FILE_MAX_BYTES) };
  await assert.rejects(() => store.writeSummary(planId, big), /size limit/);
  assert.equal(await store.readSummary(planId), null);
  assert.equal(
    (await readdir(join(location, 'previews')).length) === 0 ||
      (await readdir(join(location, 'previews', planId))).length === 0,
    true,
  );
  assert.equal((await readdir(join(location, 'preview-staging'))).length, 0);
});

test('the store refuses a relative root, a symlink root, and a group-writable root', async () => {
  await assert.rejects(
    () => new UserPreviewFiles('relative').readPlan(planId),
    /absolute directory/,
  );
  const real = await root();
  const link = `${real}-link`;
  await symlink(real, link);
  await assert.rejects(
    () => new UserPreviewFiles(link).writePlan(planId, { planId }),
    /symbolic links/,
  );
  const open = await root();
  const { chmod } = await import('node:fs/promises');
  await chmod(open, 0o777);
  await assert.rejects(
    () => new UserPreviewFiles(open).writePlan(planId, { planId }),
    /prohibit group and public writes/,
  );
});

test('an invalid JSON file is refused on read', async () => {
  const location = await root();
  const store = new UserPreviewFiles(location);
  await store.writeSummary(planId, { planId });
  await writeFile(
    join(location, 'previews', planId, 'summary.json'),
    '{bad json\n',
    'utf8',
  );
  await assert.rejects(() => store.readSummary(planId));
});
