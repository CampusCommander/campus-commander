/**
 * Guards the production tree against the Admin SDK mock (design section 4).
 * The mock is test infrastructure. Only a test file, a test helper, or a double may name it.
 * Run the file inside `nx run admin-sdk-mock-guard:test`.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/** The package specifier of the mock. A production import would name it. */
const MOCK_PACKAGE = '@campuscommander/admin-sdk-mock';
/** The double of the batch transport. A production import would name it. */
const BATCH_FAKE = 'batch-fake.mjs';
/** The double of the transport under the Google client library. */
const TRANSPORT_FAKE = 'transport-fake.mjs';
/** The names that only a test file, a test helper, or a double itself may hold. */
const DOUBLES = [MOCK_PACKAGE, BATCH_FAKE, TRANSPORT_FAKE];
/** The file names of the doubles. */
const DOUBLE_FILES = [BATCH_FAKE, TRANSPORT_FAKE];

/** True when a file name ends as a test file. */
const isTestFile = (name) => name.endsWith('.test.mjs');
/** True when a dotted name segment shows that a file serves tests: a fixture or a case. */
const isTestHelper = (name) => /\.(?:fixture|case)\./.test(name);

/** True when a file may name a double: a test file, a test helper, or a double itself. */
const mayNameDouble = (name) =>
  isTestFile(name) || isTestHelper(name) || DOUBLE_FILES.includes(name);

/** The doubles that the text names. */
function doublesNamed(text) {
  return DOUBLES.filter((name) => text.includes(name));
}

/** The production source roots, and the source root of every library. */
const roots = [
  'api/src',
  'worker/src',
  'frontend/src',
  ...readdirSync('libs')
    .filter((name) => statSync(join('libs', name)).isDirectory())
    .map((name) => join('libs', name, 'src')),
];

/** The name of every test helper in the source roots, without its extension. */
function testHelpers() {
  const helpers = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (isTestHelper(name)) helpers.push(name.replace(/\.[^.]+$/, ''));
    }
  };
  for (const root of roots) walk(root);
  return helpers;
}

test('no production source imports the Admin SDK mock', () => {
  const found = [];
  const helpers = testHelpers();
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.(?:ts|mjs|cjs|js)$/.test(name)) continue;
      // A test file or a test helper may name a double, because the doubles serve tests only.
      // The transport double itself matches the name it is known by.
      if (mayNameDouble(name)) continue;
      const text = readFileSync(path, 'utf8');
      const namesHelper = helpers.some((helper) => text.includes(helper));
      if (doublesNamed(text).length || namesHelper) found.push(path);
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(found, []);
});

test('the guard detects the mock and both fakes in a production source', () => {
  assert.deepEqual(
    doublesNamed(
      "import { startMock } from '@campuscommander/admin-sdk-mock';",
    ),
    [MOCK_PACKAGE],
  );
  assert.deepEqual(
    doublesNamed("import { fakeGoogle } from './batch-fake.mjs';"),
    [BATCH_FAKE],
  );
  assert.deepEqual(
    doublesNamed("import { fakeGoogleTransport } from './transport-fake.mjs';"),
    [TRANSPORT_FAKE],
  );
  assert.deepEqual(
    doublesNamed("import { GoogleDirectory } from './devices.ts';"),
    [],
  );
});
