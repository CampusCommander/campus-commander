/**
 * Guards the production tree against the Admin SDK mock (design section 4).
 * The mock is test infrastructure. Only a test file, a test helper, or a double may name it.
 * Run the file inside `nx run admin-sdk-mock-guard:test`.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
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
/** The worker source root, whose test helpers alone may name a double. */
const WORKER_ROOT = join('worker', 'src');
/** True when a path is under worker/src. */
const isWorkerPath = (path) => path.startsWith(WORKER_ROOT + sep);
/** True when a worker source file name ends as a helper module: a fixture or a case. */
const isHelperSourceName = (name) => /\.(?:fixture|case)\.mjs$/.test(name);
/** True when a worker source file name ends as a test helper: a helper module or a fixture. */
const isHelperName = (name) =>
  isHelperSourceName(name) || /\.fixture\.ts$/.test(name);
/** True when a source path is a test helper of worker/src. */
const isWorkerTestHelper = (path) =>
  isWorkerPath(path) && isHelperName(basename(path));

/** True when a source path may name a double: a test file, a worker helper module, or a double itself. */
const mayNameDouble = (path) =>
  isTestFile(path) ||
  (isWorkerPath(path) && isHelperSourceName(basename(path))) ||
  DOUBLE_FILES.includes(basename(path));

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

/** The text sources of the scanned roots, as path and text. */
function sources() {
  const files = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.(?:ts|mjs|cjs|js)$/.test(name)) continue;
      files.push({ path, text: readFileSync(path, 'utf8') });
    }
  };
  for (const root of roots) walk(root);
  return files;
}

/** The source paths that break the guard: a file that may not name a double or a helper yet does. */
function offenders(files) {
  const helpers = files
    .map(({ path }) => path)
    .filter(isWorkerTestHelper)
    .map((path) => basename(path).replace(/\.[^.]+$/, ''));
  return files
    .filter(({ path }) => !mayNameDouble(path))
    .filter(
      ({ text }) =>
        doublesNamed(text).length ||
        helpers.some((helper) => text.includes(helper)),
    )
    .map(({ path }) => path);
}

test('no production source imports the Admin SDK mock', () => {
  assert.deepEqual(offenders(sources()), []);
});

test('the guard exempts only worker test helpers, not dotted production names', () => {
  const file = (path, text = '') => ({ path, text });
  assert.deepEqual(
    offenders([
      file(
        'api/src/app/users/name.case.service.ts',
        "import './batch-fake.mjs';",
      ),
      file(
        'worker/src/name.case.ts',
        "import '@campuscommander/admin-sdk-mock';",
      ),
      file(
        'frontend/src/app/title.case.pipe.ts',
        "import './transport-fake.mjs';",
      ),
      file(
        'libs/job-files/src/lib/file.fixture.ts',
        "import './batch-fake.mjs';",
      ),
      file(
        'api/src/app/users/indirect.ts',
        "import { x } from '../../worker/src/import-apply-memory.fixture.mjs';",
      ),
      file(
        'worker/src/import-apply-memory.case.mjs',
        '// batch-fake.mjs, @campuscommander/admin-sdk-mock',
      ),
      file(
        'worker/src/import-apply-memory.fixture.mjs',
        "import { fake } from '../../libs/google-connection/src/lib/batch-fake.mjs';",
      ),
      file(
        'libs/google-connection/src/lib/batch-fake.mjs',
        "import './transport-fake.mjs';",
      ),
      file(
        'worker/src/job-step-echo.fixture.ts',
        "export const ECHO_TYPE = 'deviceUpdate';",
      ),
      file(
        'worker/src/prod-review.ts',
        "import { echoItem } from './job-step-echo.fixture';",
      ),
      file(
        'api/src/app/jobs/jobs.ts',
        "export { ECHO_TYPE as reviewEchoType } from '../../worker/src/job-step-echo.fixture.ts';",
      ),
    ]),
    [
      'api/src/app/users/name.case.service.ts',
      'worker/src/name.case.ts',
      'frontend/src/app/title.case.pipe.ts',
      'libs/job-files/src/lib/file.fixture.ts',
      'api/src/app/users/indirect.ts',
      'worker/src/prod-review.ts',
      'api/src/app/jobs/jobs.ts',
    ],
  );
});

test('the guard allows a production source that calls a dotted production name', () => {
  assert.deepEqual(
    offenders([
      {
        path: 'api/src/app/users/name.case.service.ts',
        text: 'export const lower = (value) => value.toLowerCase();',
      },
      {
        path: 'api/src/app/users/lowercase.ts',
        text: "import { lower } from './name.case.service';\nexport const value = lower('A');",
      },
    ]),
    [],
  );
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
