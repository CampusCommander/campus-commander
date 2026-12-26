import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  JOB_STEP_NAMES,
  JobFileExistsError,
  JobFileNotFoundError,
  JobFilePathError,
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  exportPath,
  importUsersPath,
  jobConfigPath,
  parseJobFilePath,
  resultsPath,
  stepIndexPath,
  uploadPath,
} from './job-files.ts';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** One private artifacts root, removed after the test. */
async function withRoot(run) {
  const location = await mkdtemp(join(tmpdir(), 'cc-job-files-'));
  try {
    await run(location);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
}

test('S5-B6 the import users file path is one accepted two-segment job file', () => {
  const jobId = randomUUID();
  assert.equal(importUsersPath(jobId), `${jobId}/importUsers.json`);
  assert.deepEqual(parseJobFilePath(importUsersPath(jobId)), {
    kind: 'import-users',
    jobId,
  });
  assert.throws(
    () => parseJobFilePath(`${jobId}/importUsers.json/extra`),
    JobFilePathError,
  );
});

test('the step names are the names of design section 7.1 and the audit read step', () => {
  assert.deepEqual([...JOB_STEP_NAMES].sort(), [
    'aggregateDataset',
    'buildExport',
    'fetchFromApi',
    'finalize',
    'issueCommands',
    'listFromApi',
    'pollCommands',
    'readEntityChanges',
    'readSource',
    'selectStale',
    'split',
    'updateApiData',
    'updateEntityCache',
    'updateEntityCacheAggregate',
    'validateRows',
    'verifyApiData',
    'writeSheet',
  ]);
});

test('the builders and the stored config_path parse to their parts', () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  // `config_path` holds this form in cc.jobs.
  assert.equal(`${jobId}/jobConfig.json`, jobConfigPath(jobId));
  assert.deepEqual(parseJobFilePath(`${jobId}/jobConfig.json`), {
    kind: 'config',
    jobId,
  });
  assert.deepEqual(
    parseJobFilePath(batchPath(jobId, executionId, 'split', 0)),
    {
      kind: 'batch',
      jobId,
      executionId,
      step: 'split',
      n: 0,
    },
  );
  assert.deepEqual(
    parseJobFilePath(batchResultsPath(jobId, executionId, 'updateApiData', 12)),
    { kind: 'batch-results', jobId, executionId, step: 'updateApiData', n: 12 },
  );
  assert.deepEqual(
    parseJobFilePath(
      batchResultsRoundPath(jobId, executionId, 'updateApiData', 3, 1),
    ),
    {
      kind: 'batch-results-round',
      jobId,
      executionId,
      step: 'updateApiData',
      n: 3,
      r: 1,
    },
  );
  assert.equal(
    batchResultsRoundPath(jobId, executionId, 'updateApiData', 3, 1),
    `${jobId}/${executionId}/updateApiData/batchResults3.round1.json`,
  );
  assert.equal(
    stepIndexPath(jobId, executionId, 'validateRows'),
    `${jobId}/${executionId}/validateRows/index.json`,
  );
  assert.deepEqual(
    parseJobFilePath(stepIndexPath(jobId, executionId, 'validateRows')),
    {
      kind: 'step-index',
      jobId,
      executionId,
      step: 'validateRows',
    },
  );
  assert.deepEqual(parseJobFilePath(resultsPath(jobId, executionId)), {
    kind: 'results',
    jobId,
    executionId,
  });
  assert.deepEqual(parseJobFilePath(exportPath(jobId, executionId)), {
    kind: 'export',
    jobId,
    executionId,
  });
  // The uploaded import source of one job (card 9b scope item 1).
  assert.equal(uploadPath(jobId), `${jobId}/upload.csv`);
  assert.deepEqual(parseJobFilePath(uploadPath(jobId)), {
    kind: 'upload',
    jobId,
  });
  assert.equal(
    batchPath(jobId, executionId, 'split', 0),
    `${jobId}/${executionId}/split/batch0.json`,
  );
  assert.equal(
    resultsPath(jobId, executionId),
    `${jobId}/${executionId}/results.json`,
  );
});

test('report.json parses as the report kind of one execution', () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  assert.deepEqual(parseJobFilePath(`${jobId}/${executionId}/report.json`), {
    kind: 'report',
    jobId,
    executionId,
  });
});

test('reportPath builds the report file path', async () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const module = await import('./job-files.ts');
  assert.equal(typeof module.reportPath, 'function');
  assert.equal(
    module.reportPath(jobId, executionId),
    `${jobId}/${executionId}/report.json`,
  );
  assert.throws(
    () => module.reportPath('not-a-uuid', executionId),
    JobFilePathError,
  );
});

test('parseJobFilePath refuses every other form', () => {
  const jobId = randomUUID();
  const executionId = randomUUID();
  const refused = [
    '',
    '/',
    `/${jobId}/jobConfig.json`,
    `${jobId}`,
    `${jobId}/`,
    `/${jobId}`,
    `${jobId}//jobConfig.json`,
    `${jobId}/./jobConfig.json`,
    `${jobId}/../jobConfig.json`,
    `${jobId}/..`,
    `..`,
    `.`,
    `${jobId}\\jobConfig.json`,
    `${jobId}/jobConfig.json\0`,
    `${jobId}/notes.json`,
    `${jobId}/${executionId}/summary.json`,
    `${jobId}/report.json`,
    `${jobId}/${executionId}/report.txt`,
    `${jobId}/${executionId}/Report.json`,
    `${jobId}/${executionId}/REPORT.JSON`,
    `${jobId}/${executionId}/report.json/extra`,
    `${jobId}/${executionId}/split/report.json`,
    `${jobId}/${executionId}/index.json`,
    `${jobId}/${executionId}/split/index.json/extra`,
    `${jobId}/${executionId}/split/INDEX.JSON`,
    `${jobId}/${executionId}/results.json/extra`,
    `${jobId}/${executionId}/split/batches0.json`,
    `${jobId}/${executionId}/split/batchResults0.json/extra`,
    `${jobId}/${executionId}/unknownStep/batch0.json`,
    `${jobId}/${executionId}/split/batch.json`,
    `${jobId}/${executionId}/split/batch01.json`,
    `${jobId}/${executionId}/split/batch-1.json`,
    `${jobId}/${executionId}/split/batch1.5.json`,
    `${jobId}/${executionId}/split/batch1234567890.json`,
    `${jobId}/${executionId}/split/batchResults00.json`,
    `${jobId}/${executionId}/split/batchResults0.round0.json`,
    `${jobId}/${executionId}/split/batchResults0.round01.json`,
    `${jobId}/${executionId}/split/batchResults0.round1.json.json`,
    `${jobId}/EXPORT.CSV`,
    `${jobId}/UPLOAD.CSV`,
    `${jobId}/upload.CSV`,
    `${jobId}/export.csv`,
    `not-a-uuid/jobConfig.json`,
    `${jobId}/not-a-uuid/results.json`,
    `00000000-0000-4000-8000-00000000000Z/jobConfig.json`,
    `${jobId.toUpperCase()}/jobConfig.json`,
  ];
  for (const path of refused) {
    assert.throws(
      () => parseJobFilePath(path),
      (error) =>
        error instanceof JobFilePathError &&
        error.code === 'JOB_FILE_PATH_INVALID',
      `accepted ${JSON.stringify(path)}`,
    );
  }
});

test('a refused path creates no folder and no file', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const bytes = Buffer.from('Synthetic batch\n');
    const refused = [
      '../escape/jobConfig.json',
      '/etc/jobConfig.json',
      'not-a-uuid/jobConfig.json',
      `${randomUUID()}/unknownStep/batch0.json`,
      `${randomUUID()}/${randomUUID()}/split/batch01.json`,
      `${randomUUID()}\\jobConfig.json`,
    ];
    for (const path of refused) {
      await assert.rejects(
        store.write(path, [bytes], 1024),
        (error) => error.code === 'JOB_FILE_PATH_INVALID',
      );
    }
    assert.deepEqual(await readdir(join(location, 'jobs')), []);
    assert.deepEqual(await readdir(join(location, 'job-staging')), []);
  });
});

test('the store answers exactly the five methods of the design', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    assert.deepEqual(Object.keys(store).sort(), [
      'exists',
      'openRead',
      'readJson',
      'write',
      'writeJson',
    ]);
  });
});

test('the library source removes only a staging path', async () => {
  const source = await readFile(
    new URL('./job-files.ts', import.meta.url),
    'utf8',
  );
  const calls = [
    ...source.matchAll(/\b(unlink|rm|rmdir|truncate|rename)\s*\(([^)]*)\)/g),
  ];
  assert.ok(calls.length > 0);
  for (const call of calls)
    assert.equal(
      call[2].trim(),
      'stagingPath',
      `the source removed ${call[1]}(${call[2]}) outside the staging folder`,
    );
});

test('each written file has mode 0400 and holds the written bytes', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const executionId = randomUUID();
    const bytes = Buffer.from('{"batch":0,"devices":[]}\n');
    const path = batchPath(jobId, executionId, 'split', 0);
    const descriptor = await store.write(path, bytes, 1024);
    assert.deepEqual(descriptor, {
      path,
      sizeBytes: bytes.length,
      sha256: hash(bytes),
    });
    const file = join(location, 'jobs', path);
    assert.equal((await stat(file)).mode & 0o777, 0o400);
    assert.deepEqual(await readFile(file), bytes);
    assert.equal(await store.exists(path), true);
    assert.deepEqual(await store.readJson(path, 1024), {
      batch: 0,
      devices: [],
    });
  });
});

test('writeJson writes one document and one trailing newline', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const value = { jobId, type: 'deviceUpdate', data: { devices: [] } };
    const path = jobConfigPath(jobId);
    const descriptor = await store.writeJson(path, value, 1024);
    const text = await readFile(join(location, 'jobs', path), 'utf8');
    assert.equal(text, `${JSON.stringify(value)}\n`);
    assert.equal(text.endsWith('\n'), true);
    assert.equal(descriptor.sizeBytes, Buffer.byteLength(text));
    await assert.rejects(
      store.writeJson(jobConfigPath(randomUUID()), value, 8),
      /size limit/,
    );
  });
});

test('writeJson refuses a value that does not serialize and leaves its path open', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const refused = [
      ['undefined', undefined],
      ['function', () => undefined],
      ['symbol', Symbol('job')],
      ['toJSON undefined', { toJSON: () => undefined }],
    ];
    for (const [name, value] of refused) {
      const jobId = randomUUID();
      const path = jobConfigPath(jobId);
      await assert.rejects(
        store.writeJson(path, value, 1024),
        (error) =>
          error instanceof TypeError &&
          error.message === 'The job file value is not JSON.',
        `${name} was published`,
      );
      assert.equal(await exists(join(location, 'jobs', path)), false);
      assert.equal(await exists(join(location, 'jobs', jobId)), false);
      assert.deepEqual(await readdir(join(location, 'job-staging')), []);
      const descriptor = await store.writeJson(path, { valid: name }, 1024);
      assert.equal(descriptor.path, path);
      assert.deepEqual(await store.readJson(path, 1024), { valid: name });
    }
  });
});

test('writeJson round-trips each value that serializes', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const values = [null, false, 0, '', [], { type: 'deviceUpdate' }];
    for (const value of values) {
      const jobId = randomUUID();
      const path = jobConfigPath(jobId);
      await store.writeJson(path, value, 1024);
      assert.equal(
        await readFile(join(location, 'jobs', path), 'utf8'),
        `${JSON.stringify(value)}\n`,
      );
      assert.deepEqual(await store.readJson(path, 1024), value);
      assert.deepEqual(await readdir(join(location, 'job-staging')), []);
    }
  });
});

test('a source may be one Uint8Array or an async iterable', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const executionId = randomUUID();
    const bytes = Buffer.from('{"success":[],"failure":[]}\n');
    const first = await store.write(
      resultsPath(jobId, executionId),
      (async function* () {
        yield bytes.subarray(0, 4);
        yield bytes.subarray(4);
      })(),
      1024,
    );
    assert.equal(first.sizeBytes, bytes.length);
    assert.equal(first.sha256, hash(bytes));
  });
});

test('a second write of one path throws and keeps the first bytes', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const path = jobConfigPath(jobId);
    const first = Buffer.from('{"type":"deviceUpdate"}\n');
    const second = Buffer.from('{"type":"deviceStatus"}\n');
    await store.write(path, first, 1024);
    await assert.rejects(
      store.write(path, second, 1024),
      (error) =>
        error instanceof JobFileExistsError && error.code === 'JOB_FILE_EXISTS',
    );
    assert.deepEqual(await readFile(join(location, 'jobs', path)), first);
    assert.deepEqual(await readdir(join(location, 'job-staging')), []);
  });
});

test('two writers of one path: the writer that finishes second fails', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const path = jobConfigPath(jobId);
    let held;
    const released = new Promise((resolve) => {
      held = resolve;
    });
    let reached;
    const started = new Promise((resolve) => {
      reached = resolve;
    });
    const first = store.write(
      path,
      (async function* () {
        yield Buffer.from('{"writer":');
        reached();
        await released;
        yield Buffer.from('"held"}\n');
      })(),
      1024,
    );
    await started;
    const second = await store.write(
      path,
      Buffer.from('{"writer":"fast"}\n'),
      1024,
    );
    assert.equal(second.path, path);
    held();
    await assert.rejects(first, (error) => error.code === 'JOB_FILE_EXISTS');
    assert.equal(
      await readFile(join(location, 'jobs', path), 'utf8'),
      '{"writer":"fast"}\n',
    );
  });
});

test('the final path stays absent while the source is held', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const executionId = randomUUID();
    const path = batchResultsPath(jobId, executionId, 'split', 0);
    const finalPath = join(location, 'jobs', path);
    let released;
    const gate = new Promise((resolve) => {
      released = resolve;
    });
    let reached;
    const started = new Promise((resolve) => {
      reached = resolve;
    });
    const pending = store.write(
      path,
      (async function* () {
        yield Buffer.from('{"batch":0}');
        reached();
        await gate;
        yield Buffer.from('\n');
      })(),
      1024,
    );
    await started;
    assert.equal(await exists(finalPath), false);
    assert.equal((await readdir(join(location, 'job-staging'))).length, 1);
    released();
    await pending;
    assert.equal(await exists(finalPath), true);
    assert.deepEqual(await readdir(join(location, 'job-staging')), []);
  });
});

test('a failed or oversized source leaves no final file and no staging file', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const executionId = randomUUID();
    const failedPath = batchResultsPath(jobId, executionId, 'split', 0);
    await assert.rejects(
      store.write(
        failedPath,
        (async function* () {
          yield Buffer.from('{"partial":');
          throw new Error('Synthetic read failure.');
        })(),
        1024,
      ),
      /Synthetic read failure/,
    );
    assert.equal(await exists(join(location, 'jobs', failedPath)), false);
    const oversizedPath = batchResultsPath(jobId, executionId, 'split', 1);
    await assert.rejects(
      store.write(oversizedPath, [Buffer.from('12345678')], 4),
      /size limit/,
    );
    assert.equal(await exists(join(location, 'jobs', oversizedPath)), false);
    assert.deepEqual(await readdir(join(location, 'job-staging')), []);
  });
});

test('a symbolic link at the job folder, the execution folder, or the file is refused', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const bytes = Buffer.from('{"type":"deviceUpdate"}\n');
    const target = join(location, 'target');
    await mkdir(target, { mode: 0o700 });

    const linkedJob = randomUUID();
    await symlink(target, join(location, 'jobs', linkedJob));
    await assert.rejects(store.write(jobConfigPath(linkedJob), bytes, 1024));
    await assert.rejects(store.openRead(jobConfigPath(linkedJob)));

    const jobId = randomUUID();
    await store.write(jobConfigPath(jobId), bytes, 1024);
    const executionId = randomUUID();
    await symlink(target, join(location, 'jobs', jobId, executionId));
    await assert.rejects(
      store.write(resultsPath(jobId, executionId), bytes, 1024),
    );
    await assert.rejects(store.openRead(resultsPath(jobId, executionId)));

    const linkedFile = randomUUID();
    const linkedExecution = randomUUID();
    await store.write(resultsPath(linkedFile, linkedExecution), bytes, 1024);
    const realFile = join(target, 'results.json');
    await writeFile(realFile, '{"status":"completed"}\n');
    const finalPath = join(
      location,
      'jobs',
      resultsPath(linkedFile, linkedExecution),
    );
    await rm(finalPath);
    await symlink(realFile, finalPath);
    await assert.rejects(
      store.write(resultsPath(linkedFile, linkedExecution), bytes, 1024),
    );
    await assert.rejects(
      store.openRead(resultsPath(linkedFile, linkedExecution)),
    );
    await assert.rejects(
      store.exists(resultsPath(linkedFile, linkedExecution)),
    );
  });
});

test('a relative, linked, or group-writable location, jobs, or job-staging is refused', async () => {
  await withRoot(async (location) => {
    await assert.rejects(createJobFileStore({ location: 'relative/root' }));
    await assert.rejects(createJobFileStore({ location: `${location}/.` }));
    const linked = join(location, 'linked');
    await symlink(location, linked);
    await assert.rejects(createJobFileStore({ location: linked }));

    const writable = await mkdtemp(join(tmpdir(), 'cc-job-files-open-'));
    try {
      await chmod(writable, 0o770);
      await assert.rejects(createJobFileStore({ location: writable }));
    } finally {
      await rm(writable, { recursive: true, force: true });
    }

    const jobRoot = await mkdtemp(join(tmpdir(), 'cc-job-files-jobs-'));
    try {
      await mkdir(join(jobRoot, 'jobs'), { mode: 0o700 });
      await chmod(join(jobRoot, 'jobs'), 0o770);
      await assert.rejects(createJobFileStore({ location: jobRoot }));
    } finally {
      await rm(jobRoot, { recursive: true, force: true });
    }

    const stagingRoot = await mkdtemp(join(tmpdir(), 'cc-job-files-staging-'));
    try {
      await mkdir(join(stagingRoot, 'job-staging'), { mode: 0o700 });
      await chmod(join(stagingRoot, 'job-staging'), 0o770);
      await assert.rejects(createJobFileStore({ location: stagingRoot }));
    } finally {
      await rm(stagingRoot, { recursive: true, force: true });
    }

    const linkTargetRoot = await mkdtemp(join(tmpdir(), 'cc-job-files-link-'));
    try {
      await mkdir(join(linkTargetRoot, 'target'));
      await symlink(
        join(linkTargetRoot, 'target'),
        join(linkTargetRoot, 'jobs'),
      );
      await assert.rejects(createJobFileStore({ location: linkTargetRoot }));
    } finally {
      await rm(linkTargetRoot, { recursive: true, force: true });
    }
  });
});

test('a missing file answers a not-found error and a folder answers an error', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const executionId = randomUUID();
    const missing = join(location, 'jobs', resultsPath(jobId, executionId));
    assert.equal(await store.exists(resultsPath(jobId, executionId)), false);
    await assert.rejects(
      store.openRead(resultsPath(jobId, executionId)),
      (error) =>
        error instanceof JobFileNotFoundError &&
        error.code === 'JOB_FILE_NOT_FOUND',
    );
    await assert.rejects(store.readJson(resultsPath(jobId, executionId), 1024));
    await mkdir(missing, { recursive: true });
    await assert.rejects(
      store.openRead(resultsPath(jobId, executionId)),
      /not a regular file/,
    );
    await assert.rejects(store.exists(resultsPath(jobId, executionId)));
  });
});

test('readJson refuses a file above its limit', async () => {
  await withRoot(async (location) => {
    const store = await createJobFileStore({ location });
    const jobId = randomUUID();
    const path = jobConfigPath(jobId);
    await store.writeJson(path, { type: 'deviceUpdate', pads: ' ' }, 256);
    await assert.rejects(store.readJson(path, 4), /size limit/);
    assert.deepEqual(await store.readJson(path, 256), {
      type: 'deviceUpdate',
      pads: ' ',
    });
  });
});
