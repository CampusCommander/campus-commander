import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources, and it does
 * not resolve the workspace package alias. Compile the API sources for this test and map the
 * deployment package to its source entry, as the route tests do.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'deployment')
      return nextResolve(
        new URL('../../../../deployment/src/index.ts', import.meta.url).href,
        context,
      );
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        (context.parentURL?.includes('/api/src/') ||
          context.parentURL?.includes('/deployment/src/'))
      )
        return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (
      url.endsWith('.ts') &&
      (url.includes('/api/src/') || url.includes('/deployment/src/'))
    ) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { ConfigurationService, parseInstallerBatchConcurrency } = await import(
  '../configuration/configuration.service.ts'
);
const { JobBatchDispatcher } = await import('./job-batch-dispatcher.ts');
const { JobService } = await import('./job-service.ts');

const CUSTOMER = 'C0123456';
const INVALID = 'The installer batch concurrency is invalid.';

/** Run one check with the installer variable set to the value, and restore both variables. */
const withInstallerValue = (value, run) => {
  const config = process.env['CC_CONFIG_FILE'];
  const concurrency = process.env['CC_JOB_BATCH_CONCURRENCY'];
  delete process.env['CC_CONFIG_FILE'];
  if (value === undefined) delete process.env['CC_JOB_BATCH_CONCURRENCY'];
  else process.env['CC_JOB_BATCH_CONCURRENCY'] = value;
  try {
    return run();
  } finally {
    if (config === undefined) delete process.env['CC_CONFIG_FILE'];
    else process.env['CC_CONFIG_FILE'] = config;
    if (concurrency === undefined)
      delete process.env['CC_JOB_BATCH_CONCURRENCY'];
    else process.env['CC_JOB_BATCH_CONCURRENCY'] = concurrency;
  }
};

/** A database that records each statement and answers the reserve call with no batch. */
const databaseOf = () => {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push({ text, values });
        if (text.includes('cc.reserve_job_batches'))
          return { rows: [{ result: [] }] };
        return { rows: [] };
      },
    },
  };
};

const orchestrationOf = () => ({
  startJobBatch: async () => 'execution-1',
  startDeviceUpdate: async () => 'device-execution',
  startDeviceUpdateReconcile: async () => 'reconcile-execution',
  startDeviceCommandPoll: async () => 'poll-execution',
});

const cacheOf = () => ({
  get: async () => null,
  set: async () => 1,
  release: async () => 1,
  publish: async () => 1,
  increment: async () => 1,
});

test('an unset variable answers null', () =>
  withInstallerValue(undefined, () => {
    assert.equal(parseInstallerBatchConcurrency(undefined), null);
    assert.equal(new ConfigurationService().jobBatchConcurrency, null);
  }));

test('a decimal integer from 1 to 64 answers a number', () => {
  for (const value of ['1', '4', '64'])
    withInstallerValue(value, () => {
      assert.equal(parseInstallerBatchConcurrency(value), Number(value));
      assert.equal(
        new ConfigurationService().jobBatchConcurrency,
        Number(value),
      );
    });
});

test('any other value stops the API start', () => {
  for (const value of ['0', '65', '4.5', '-4', '04', ' 4', '4x', ''])
    withInstallerValue(value, () => {
      assert.throws(
        () => parseInstallerBatchConcurrency(value),
        { message: INVALID },
        `the parser accepts ${JSON.stringify(value)}`,
      );
      assert.throws(
        () => new ConfigurationService(),
        { message: INVALID },
        `the configuration accepts ${JSON.stringify(value)}`,
      );
    });
});

test('a dispatcher passes the installer value to the reserve call', async () => {
  const database = databaseOf();
  const dispatcher = new JobBatchDispatcher({
    database,
    transaction: async (run) => run(database.connection),
    storage: {},
    orchestration: orchestrationOf(),
    installerBatchConcurrency: 6,
  });
  assert.deepEqual(await dispatcher.reserve(CUSTOMER), []);
  assert.deepEqual(database.calls[0].values, [CUSTOMER, 6]);
});

test('a dispatcher without the option passes null', async () => {
  const database = databaseOf();
  const dispatcher = new JobBatchDispatcher({
    database,
    transaction: async (run) => run(database.connection),
    storage: {},
    orchestration: orchestrationOf(),
  });
  await dispatcher.reserve(CUSTOMER);
  assert.deepEqual(database.calls[0].values, [CUSTOMER, null]);
});

test('a job service built with the installer value passes it to the reserve call', async () => {
  const database = databaseOf();
  const service = new JobService({
    database,
    cache: cacheOf(),
    orchestration: orchestrationOf(),
    storage: {},
    transaction: async (run) => run(database.connection),
    installerBatchConcurrency: 6,
    clock: () => 0,
  });
  assert.equal(await service.dispatchBatches(CUSTOMER), 0);
  const reserve = database.calls.find((call) =>
    call.text.includes('cc.reserve_job_batches'),
  );
  assert.deepEqual(reserve.values, [CUSTOMER, 6]);
});
