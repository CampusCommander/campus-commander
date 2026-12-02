import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createChecks } from './device-write-confirm.integration.mjs';

/**
 * The failure gate of the B9c confirmation suite. The suite collects one line per check and throws
 * after its cleanup when any check failed, as the adjacent device suites do. Without the throw, a
 * failed check only prints a line and the caller resolves, as review round 1 (R1) found.
 */

const moduleUrl = pathToFileURL(
  resolve(import.meta.dirname, 'device-write-confirm.integration.mjs'),
).href;

/** Run one check recorder in a child process and answer its exit code and stderr. */
function isolated(checkBody) {
  const script = [
    `import { createChecks } from ${JSON.stringify(moduleUrl)};`,
    `const checks = createChecks('Device write confirmation checks failed');`,
    `await checks.check('a submitted check', ${checkBody});`,
    `checks.finish();`,
  ].join('\n');
  return spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', script],
    { encoding: 'utf8' },
  );
}

test('a passing run answers its check lines', async () => {
  const checks = createChecks('Device write confirmation checks failed');
  await checks.check('a submitted check', async () => undefined);
  assert.deepEqual(checks.finish(), ['a submitted check: pass']);
});

test('a failed check fails the suite and names it', async () => {
  const checks = createChecks('Device write confirmation checks failed');
  await checks.check('a passing check', async () => undefined);
  await checks.check('a failing check', async () => {
    assert.equal(true, false, 'synthetic failure');
  });
  assert.throws(
    () => checks.finish(),
    /Device write confirmation checks failed: a failing check/,
  );
});

test('an isolated invocation exits nonzero when a submitted check fails', () => {
  const result = isolated(
    `async () => { throw new Error('synthetic failure'); }`,
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /Device write confirmation checks failed: a submitted check/,
  );
});

test('an isolated invocation exits zero when every check passes', () => {
  const result = isolated('async () => undefined');
  assert.equal(result.status, 0, result.stderr);
});
