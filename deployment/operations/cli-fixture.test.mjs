import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createOperationsCliFixture,
  withDatabaseEndpoint,
} from './cli-fixture.mjs';

async function operatorFixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'cc-cli-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const trace = join(root, 'docker-args');
  await mkdir(bin);
  await writeFile(
    join(bin, 'docker'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(
  process.env.CC_CLI_FIXTURE_TRACE,
  JSON.stringify(process.argv.slice(2)) + '\\n',
);
process.stdout.write('{}\\n');
`,
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  const previousTrace = process.env.CC_CLI_FIXTURE_TRACE;
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.CC_CLI_FIXTURE_TRACE = trace;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousTrace === undefined) delete process.env.CC_CLI_FIXTURE_TRACE;
    else process.env.CC_CLI_FIXTURE_TRACE = previousTrace;
  });
  const operator = await createOperationsCliFixture(
    join(root, 'operator-cli'),
    async () => Buffer.alloc(32),
    { container: true, mountDirectories: [root], ...options },
  );
  await operator.run('verify', {
    backupDirectory: join(root, 'backup'),
    keyRecovery: {
      id: 'synthetic-key',
      version: 1,
      reference: { provider: 'file', path: '/run/secrets/backup-key' },
    },
  });
  const calls = (await readFile(trace, 'utf8')).trim().split('\n');
  return JSON.parse(calls[0]);
}

test('operator CLI container joins the supplied bridge network', async (t) => {
  const args = await operatorFixture(t, {
    containerNetwork: 'cc-test-network',
  });
  const index = args.indexOf('--network');
  assert.notEqual(index, -1);
  assert.equal(args[index + 1], 'cc-test-network');
  assert.ok(!args.includes('--add-host'));
});

test('operator CLI container keeps host networking without a bridge network', async (t) => {
  const args = await operatorFixture(t, {});
  const index = args.indexOf('--network');
  assert.notEqual(index, -1);
  assert.equal(args[index + 1], 'host');
});

test('database endpoints separate host and container origins', async () => {
  const config = JSON.parse(
    await readFile(
      new URL('../examples/all-docker.json', import.meta.url),
      'utf8',
    ),
  );
  const containerConfig = withDatabaseEndpoint(config, {
    host: 'restore-database',
    port: 5432,
  });
  const hostConfig = withDatabaseEndpoint(containerConfig, {
    host: '127.0.0.1',
    port: 43210,
  });
  for (const key of ['applicationDatabase', 'kestraDatabase']) {
    assert.equal(
      containerConfig.services[key].endpoint.url,
      'postgresql://restore-database:5432',
    );
    assert.equal(
      hostConfig.services[key].endpoint.url,
      'postgresql://127.0.0.1:43210',
    );
    assert.equal(
      containerConfig.services[key].database,
      config.services[key].database,
    );
  }
});
