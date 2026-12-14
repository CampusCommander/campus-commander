import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * The start of an API instance that has no configured artifacts location (PR #431 regression).
 * `DeviceExportsService` builds its job file store on the first file read, so the module factory
 * starts with an empty location, and the export file route answers its own 503. The second test
 * pins the one-creation rule of the lazy store.
 *
 * `device-exports.test.mjs` compiles the TypeScript the same way, because Node's type stripping
 * does not transform the Nest decorators.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    // The production tsconfig maps `deployment` to the workspace source. Node needs the same map
    // before the module graph of a Nest module can load.
    if (specifier === 'deployment')
      return {
        url: new URL('../../../../deployment/src/index.ts', import.meta.url)
          .href,
        shortCircuit: true,
      };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        context.parentURL?.includes('/deployment/')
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

const require = createRequire(import.meta.url);
const { ServiceUnavailableException } = require('@nestjs/common');

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const jobId = '44444444-4444-4444-8444-444444444444';
const executionId = '55555555-5555-4555-8555-555555555555';
/** A fixture time relative to the clock of the run, as the export suite keeps its own. */
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
  },
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  csrfToken: 'a'.repeat(64),
};
const current = { customerId: customer, generation: 3 };

const { DevicesModule } = await import('./devices.module.ts');
const { DeviceExportsService } = await import('./device-exports.service.ts');

test('the export service starts without an artifacts location and its file route fails cleanly', async () => {
  const providers = Reflect.getMetadata('providers', DevicesModule) ?? [];
  const provider = providers.find(
    (entry) => entry?.provide?.name === 'DeviceExportsService',
  );
  assert.ok(
    provider?.useFactory,
    'The devices module declares the export service factory.',
  );
  const statements = [];
  const database = {
    connection: {
      query: async (text, values) => {
        statements.push({ text, values });
        return {
          rows: [
            {
              result: {
                jobId,
                visible: true,
                folder: jobId,
                execution: { number: 1, executionId, status: 'succeeded' },
              },
            },
          ],
        };
      },
    },
  };
  const answers = new Map([
    ['DatabaseService', database],
    ['CacheService', { get: async () => null }],
    ['JobStart', {}],
    ['DriveService', {}],
    // No deployment configuration: the artifacts location is the empty string.
    ['ConfigurationService', { deployment: undefined }],
  ]);
  const args = provider.inject.map((token) => {
    assert.ok(answers.has(token.name), `The test answers ${token.name}.`);
    return answers.get(token.name);
  });
  const service = await provider.useFactory(...args);
  assert.ok(
    service instanceof DeviceExportsService,
    'The factory builds the export service without an artifacts location.',
  );
  await assert.rejects(
    () => service.file(session, current, 'EXP-001'),
    (error) => {
      assert.ok(
        error instanceof ServiceUnavailableException,
        `The file route answers its own 503: ${error}`,
      );
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), { reason: 'storage-unavailable' });
      return true;
    },
  );
  assert.match(
    String(statements[0]?.text),
    /cc\.read_export_execution/,
    'The file route reads the job before it opens the store.',
  );
});

test('the file adapter creates its store once after creation succeeds, and retries a refusal', async () => {
  const { exportFiles } = await import('./device-exports.ts');
  let created = 0;
  let refused = true;
  const store = {
    openRead: async () => Readable.from([]),
    readJson: async () => ({ options: { purpose: 'edit' } }),
    exists: async () => true,
  };
  const files = exportFiles('', async () => {
    created += 1;
    if (refused) throw new Error('The job file storage is unavailable.');
    return store;
  });
  await assert.rejects(() => files.readJson('jobConfig.json', 1024));
  assert.equal(created, 1, 'The first read builds the store.');
  refused = false;
  await files.readJson('jobConfig.json', 1024);
  assert.equal(created, 2, 'The read after a refusal builds the store again.');
  await files.exists('export.csv');
  await files.openRead('export.csv');
  assert.equal(
    created,
    2,
    'The later reads reuse the creation that succeeded.',
  );
});
