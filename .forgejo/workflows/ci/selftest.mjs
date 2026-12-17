#!/usr/bin/env node
// Regression checks for the Forgejo gate helpers.
//
// Runs against a controlled Docker CLI stub (selftest-stub.mjs) so it needs no
// Docker daemon. It covers:
// - R5: image-declared and caller anonymous volumes receive ownership labels,
//   the fixture teardown removes the exact owned volume, and cleanup.sh removes
//   interrupted leftovers by label filter.
// - R6: caller cc.card/cc.ci_run/cc.ci_job labels cannot replace the gate's.
// - R7: Compose refuses creation when the ownership override cannot be built.
// - Base selection: a branch push compares from the merge base with main, a
//   main push keeps the push previous tip with the HEAD^ fallback, and a
//   branch without a merge base fails the step.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const shimPath = existsSync(join(scriptDir, 'docker-shim.sh'))
  ? join(scriptDir, 'docker-shim.sh')
  : join(scriptDir, 'docker');
const cleanupPath = join(scriptDir, 'cleanup.sh');
const selectBasePath = join(scriptDir, 'select-base.sh');
const workflowPath = [
  join(scriptDir, '..', 'ci.yml'),
  join(process.cwd(), '.forgejo/workflows/ci.yml'),
].find((path) => existsSync(path));
const stubPath = join(scriptDir, 'selftest-stub.mjs');
const root = mkdtempSync(
  join(process.env.RUNNER_TEMP || tmpdir(), 'cc-ci-selftest-'),
);
const nodeBinDir = dirname(process.execPath);

const writeExecutable = (path, text) => {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

const gitIdentityEnv = {
  GIT_AUTHOR_NAME: 'Forgejo CI Selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.org',
  GIT_COMMITTER_NAME: 'Forgejo CI Selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.org',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const git = (cwd, args) => {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...gitIdentityEnv },
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed: ${result.stderr}`,
  );
  return result.stdout.trim();
};

const makeGitRepo = (name) => {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  return repo;
};

const commitFile = (repo, name, content, message) => {
  writeFileSync(join(repo, name), content);
  git(repo, ['add', name]);
  git(repo, ['commit', '--quiet', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
};

const runSelectBase = (repo, { ref, before }) => {
  const envFile = join(repo, 'github-env');
  writeFileSync(envFile, '');
  const result = spawnSync('bash', [selectBasePath], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...gitIdentityEnv,
      GITHUB_REF: ref,
      BASE_REVISION: before,
      GITHUB_ENV: envFile,
    },
  });
  const output = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  const nxBases = output
    .split('\n')
    .filter((line) => line.startsWith('NX_BASE='))
    .map((line) => line.slice('NX_BASE='.length));
  return { result, nxBases };
};

// A release head: one card commit on a branch, then a merge of an advanced main.
const buildReleaseHeadRepo = (name) => {
  const repo = makeGitRepo(name);
  const rootCommit = commitFile(repo, 'root.txt', 'root\n', 'root');
  git(repo, ['checkout', '--quiet', '-b', 'codex/card']);
  const cardCommit = commitFile(repo, 'card.txt', 'card\n', 'card change');
  git(repo, ['checkout', '--quiet', 'main']);
  const mainCommit = commitFile(
    repo,
    'main.txt',
    'main\n',
    'main advance after the card commit',
  );
  git(repo, ['checkout', '--quiet', 'codex/card']);
  git(repo, ['merge', '--quiet', '--no-ff', 'main', '-m', 'merge main']);
  const headCommit = git(repo, ['rev-parse', 'HEAD']);
  assert.equal(git(repo, ['rev-parse', 'HEAD^']), cardCommit);
  assert.equal(git(repo, ['merge-base', 'HEAD', mainCommit]), mainCommit);
  git(repo, ['update-ref', 'refs/remotes/origin/main', mainCommit]);
  return { repo, rootCommit, cardCommit, mainCommit, headCommit };
};

const buildMainPushRepo = (name) => {
  const repo = makeGitRepo(name);
  const rootCommit = commitFile(repo, 'root.txt', 'root\n', 'root');
  const firstMain = commitFile(repo, 'main-a.txt', 'a\n', 'main commit one');
  const secondMain = commitFile(repo, 'main-b.txt', 'b\n', 'main commit two');
  git(repo, ['update-ref', 'refs/remotes/origin/main', secondMain]);
  return { repo, rootCommit, firstMain, secondMain };
};

const stubWrapper = join(root, 'stub-docker');
writeExecutable(
  stubWrapper,
  `#!/bin/sh\nexec "${process.execPath}" "${stubPath}" "$@"\n`,
);
const binDir = join(root, 'bin');
mkdirSync(binDir);
writeExecutable(
  join(binDir, 'docker'),
  `#!/bin/sh\nexec bash "${shimPath}" "$@"\n`,
);
const stateDir = join(root, 'state');
mkdirSync(stateDir);
const logPath = join(root, 'stub.log');
const stubStatePath = join(root, 'stub-state.json');
writeFileSync(logPath, '');
writeFileSync(
  stubStatePath,
  JSON.stringify({ volumes: {}, containers: {}, networks: {}, images: [] }),
);

const baseEnv = {
  ...process.env,
  PATH: `${nodeBinDir}:${binDir}:${process.env.PATH}`,
  CC_DOCKER_SHIM_REAL: stubWrapper,
  CC_CI_RUN_ID: '7',
  CC_CI_JOB: 'selftest',
  CC_CARD: 't_1134f9d7',
  CC_CI_RUN_TAG: 'cc-6-r7',
  CC_CI_STATE: stateDir,
  STUB_LOG: logPath,
  STUB_STATE: stubStatePath,
};

const runShim = (args, env = {}) =>
  spawnSync('bash', [shimPath, ...args], {
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });

const readLog = (path = logPath) => {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};
const clearLog = (path = logPath) => writeFileSync(path, '');
const readStubState = (path = stubStatePath) =>
  JSON.parse(readFileSync(path, 'utf8'));

const labelsFromOptions = (options) => {
  const labels = [];
  for (let index = 0; index < options.length; index += 1) {
    const token = options[index];
    if (token === '--label' || token === '-l') {
      labels.push(options[index + 1]);
      index += 1;
    } else if (token.startsWith('--label=')) labels.push(token.slice(8));
    else if (token.startsWith('-l') && token.length > 2)
      labels.push(token.slice(2).replace(/^=/, ''));
  }
  return labels;
};

const hasGateOwnership = (labels) => {
  assert.ok(labels.includes('cc.card=t_1134f9d7'), `card missing: ${labels}`);
  assert.ok(labels.includes('cc.ci_run=7'), `run missing: ${labels}`);
  assert.ok(labels.includes('cc.ci_job=selftest'), `job missing: ${labels}`);
};

const checks = [];
const check = (name, fn) => {
  try {
    fn();
    checks.push(name);
    process.stdout.write(`ci selftest: pass ${name}\n`);
  } catch (error) {
    process.stderr.write(
      `ci selftest: FAIL ${name}\n${error.stack ?? error}\n`,
    );
    throw error;
  }
};

try {
  check('Compose ownership override control', () => {
    clearLog();
    const result = runShim([
      'compose',
      '-f',
      'app.yml',
      '-p',
      'proj',
      'up',
      '-d',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const calls = readLog();
    const config = calls.find(
      (call) => call.args[0] === 'compose' && call.args.includes('config'),
    );
    assert.ok(config, 'compose config was not called');
    const up = calls.find((call) => call.args.includes('up'));
    assert.ok(up, 'compose up was not called');
    const overrideEntry = Object.values(up.files).find(
      (value) => value?.services && value?.volumes,
    );
    assert.ok(overrideEntry, 'override file was not passed to compose up');
    for (const service of Object.values(overrideEntry.services))
      hasGateOwnership(
        [
          service.labels['cc.card'],
          service.labels['cc.ci_run'],
          service.labels['cc.ci_job'],
        ].map(
          (value, index) =>
            `${['cc.card', 'cc.ci_run', 'cc.ci_job'][index]}=${value}`,
        ),
      );
    assert.equal(overrideEntry.volumes.outside, undefined);
    assert.equal(overrideEntry.networks.shared, undefined);
    assert.equal(overrideEntry.volumes.data.labels['cc.card'], 't_1134f9d7');
    assert.equal(overrideEntry.volumes.data.labels['cc.ci_run'], '7');
    assert.equal(
      overrideEntry.networks.default.labels['cc.ci_job'],
      'selftest',
    );
    assert.ok(
      readFileSync(join(stateDir, 'compose-projects'), 'utf8')
        .split('\n')
        .includes('proj'),
    );
  });

  check('Compose refuses when the model cannot be rendered', () => {
    clearLog();
    const result = runShim(
      ['compose', '-f', 'app.yml', '-p', 'proj', 'up', '-d'],
      {
        STUB_COMPOSE_CONFIG: 'fail',
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing compose up/);
    const calls = readLog();
    assert.equal(calls.filter((call) => call.args.includes('up')).length, 0);
    assert.equal(
      calls.filter(
        (call) => call.args[0] === 'compose' && call.args.includes('config'),
      ).length,
      1,
    );
  });

  check('Compose refuses when the label helper fails', () => {
    clearLog();
    const brokenDir = join(root, 'broken');
    mkdirSync(brokenDir);
    copyFileSync(shimPath, join(brokenDir, 'docker-shim.sh'));
    copyFileSync(
      join(scriptDir, 'docker-args.mjs'),
      join(brokenDir, 'docker-args.mjs'),
    );
    writeFileSync(join(brokenDir, 'compose-labels.mjs'), 'process.exit(4);\n');
    const result = spawnSync(
      'bash',
      [
        join(brokenDir, 'docker-shim.sh'),
        'compose',
        '-f',
        'app.yml',
        '-p',
        'proj',
        'up',
        '-d',
      ],
      { encoding: 'utf8', env: baseEnv },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing compose up/);
    const calls = readLog();
    assert.equal(calls.filter((call) => call.args.includes('up')).length, 0);
  });

  check('Compose refuses when ownership temp files cannot be created', () => {
    clearLog();
    const blocked = join(root, 'blocked-file');
    writeFileSync(blocked, 'not a directory\n');
    const result = runShim(
      ['compose', '-f', 'app.yml', '-p', 'proj', 'up', '-d'],
      {
        CC_CI_STATE: join(blocked, 'state'),
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing compose up/);
    assert.equal(readLog().length, 0);
  });

  check('Run caller labels cannot replace the card ownership', () => {
    clearLog();
    const result = runShim([
      'run',
      '--rm',
      '--name',
      'labels-run',
      '--label',
      'cc.card=cc-card-unset',
      '--label=cc.ci_run=99',
      '-l',
      'cc.ci_job=wrong',
      '--label',
      'campus-commander.test=CC-7',
      'stub/novolumes:1',
      'node',
      'script.js',
      '--label',
      'cc.card=keepme',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const call = readLog().find(
      (entry) =>
        entry.args[0] === 'run' && entry.args.includes('stub/novolumes:1'),
    );
    assert.ok(call, 'run was not invoked');
    const imageIndex = call.args.indexOf('stub/novolumes:1');
    const optionLabels = labelsFromOptions(call.args.slice(0, imageIndex));
    hasGateOwnership(optionLabels);
    assert.ok(optionLabels.includes('campus-commander.test=CC-7'));
    for (const forbidden of [
      'cc-card-unset',
      'cc.ci_run=99',
      'cc.ci_job=wrong',
    ])
      assert.ok(!optionLabels.some((label) => label.includes(forbidden)));
    assert.deepEqual(call.args.slice(imageIndex), [
      'stub/novolumes:1',
      'node',
      'script.js',
      '--label',
      'cc.card=keepme',
    ]);
  });

  check(
    'Volume, network, build, and container labels cannot replace ownership',
    () => {
      clearLog();
      let result = runShim([
        'volume',
        'create',
        '--label',
        'cc.card=cc-card-unset',
        '--label',
        'campus-commander.test=x',
        'vol-a',
      ]);
      assert.equal(result.status, 0, result.stderr);
      let call = readLog().find(
        (entry) => entry.args[0] === 'volume' && entry.args[1] === 'create',
      );
      let labels = labelsFromOptions(call.args.slice(2, -1));
      hasGateOwnership(labels);
      assert.ok(labels.includes('campus-commander.test=x'));
      assert.ok(!labels.some((label) => label.includes('cc-card-unset')));

      clearLog();
      result = runShim([
        'network',
        'create',
        '--label',
        'cc.card=other',
        'net-a',
      ]);
      assert.equal(result.status, 0, result.stderr);
      call = readLog().find(
        (entry) => entry.args[0] === 'network' && entry.args[1] === 'create',
      );
      labels = labelsFromOptions(call.args.slice(2, -1));
      hasGateOwnership(labels);
      assert.ok(!labels.some((label) => label.includes('cc.card=other')));

      clearLog();
      result = runShim([
        'build',
        '--label',
        'cc.card=other',
        '--tag',
        'campus-commander/api:cc-6',
        '.',
      ]);
      assert.equal(result.status, 0, result.stderr);
      call = readLog().find((entry) => entry.args[0] === 'build');
      labels = labelsFromOptions(call.args.slice(1, -1));
      hasGateOwnership(labels);
      assert.ok(call.args.includes('campus-commander/api:cc-6-r7'));
      assert.ok(!call.args.includes('campus-commander/api:cc-6'));

      clearLog();
      result = runShim(['build', '-t', 'campus-commander/worker:cc-6', '.']);
      assert.equal(result.status, 0, result.stderr);
      call = readLog().find((entry) => entry.args[0] === 'build');
      assert.ok(call.args.includes('campus-commander/worker:cc-6-r7'));

      clearLog();
      result = runShim([
        'container',
        'run',
        '--label',
        'cc.card=other',
        '--name',
        'c-run',
        'stub/novolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      call = readLog().find(
        (entry) => entry.args[0] === 'container' && entry.args[1] === 'run',
      );
      const imageIndex = call.args.indexOf('stub/novolumes:1');
      labels = labelsFromOptions(call.args.slice(2, imageIndex));
      hasGateOwnership(labels);
      assert.ok(!labels.some((label) => label.includes('cc.card=other')));
    },
  );

  check('Image-declared volume is created with ownership and mounted', () => {
    clearLog();
    const result = runShim([
      'run',
      '-d',
      '--name',
      'authdb',
      'stub/withvolumes:1',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const calls = readLog();
    const volumeCreate = calls.find(
      (call) => call.args[0] === 'volume' && call.args[1] === 'create',
    );
    assert.ok(volumeCreate, 'image-declared volume was not created');
    const name = volumeCreate.name;
    assert.match(name, /^cc-r7-iv-[0-9a-f]{16}$/);
    hasGateOwnership(labelsFromOptions(volumeCreate.args.slice(2)));
    assert.ok(volumeCreate.labels['cc.ci_anonymous_volume'] === '1');
    const state = readStubState();
    assert.equal(state.volumes[name].Labels['cc.card'], 't_1134f9d7');
    assert.equal(state.volumes[name].Labels['cc.ci_run'], '7');
    assert.equal(state.volumes[name].Labels['cc.ci_job'], 'selftest');
    const runCall = calls.find(
      (call) =>
        call.args[0] === 'run' && call.args.includes('stub/withvolumes:1'),
    );
    const mountIndex = runCall.args.indexOf('-v');
    assert.ok(mountIndex >= 0);
    assert.equal(runCall.args[mountIndex + 1], `${name}:/data`);
    const imageIndex = runCall.args.indexOf('stub/withvolumes:1');
    hasGateOwnership(labelsFromOptions(runCall.args.slice(0, imageIndex)));
  });

  check(
    'Caller mounts suppress duplicate volume creation and anonymous mounts are owned',
    () => {
      clearLog();
      let result = runShim([
        'run',
        '--name',
        'db-exact',
        '-v',
        'caller-data:/data',
        'stub/withvolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      let calls = readLog();
      assert.equal(
        calls.filter(
          (call) => call.args[0] === 'volume' && call.args[1] === 'create',
        ).length,
        0,
      );
      let runCall = calls.find((call) => call.args[0] === 'run');
      assert.ok(runCall.args.join('\0').includes('caller-data:/data'));
      assert.ok(!runCall.args.join('\0').includes('cc-r7-iv-'));

      clearLog();
      result = runShim([
        'run',
        '--name',
        'db-mount-exact',
        '--mount',
        'type=volume,source=caller-data,target=/data',
        'stub/withvolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      calls = readLog();
      assert.equal(
        calls.filter(
          (call) => call.args[0] === 'volume' && call.args[1] === 'create',
        ).length,
        0,
      );

      clearLog();
      result = runShim([
        'run',
        '--name',
        'db-anon',
        '-v',
        '/data',
        'stub/withvolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      calls = readLog();
      const anonymousCreates = calls.filter(
        (call) => call.args[0] === 'volume' && call.args[1] === 'create',
      );
      assert.equal(anonymousCreates.length, 1);
      runCall = calls.find((call) => call.args[0] === 'run');
      const mountIndex = runCall.args.indexOf('-v');
      assert.equal(
        runCall.args[mountIndex + 1],
        `${anonymousCreates[0].name}:/data`,
      );

      clearLog();
      result = runShim([
        'run',
        '--name',
        'db-mount-anon',
        '--mount',
        'type=volume,target=/data',
        'stub/withvolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      calls = readLog();
      const mountCreates = calls.filter(
        (call) => call.args[0] === 'volume' && call.args[1] === 'create',
      );
      assert.equal(mountCreates.length, 1);
      runCall = calls.find((call) => call.args[0] === 'run');
      const mountIndex2 = runCall.args.indexOf('--mount');
      assert.equal(
        runCall.args[mountIndex2 + 1],
        `type=volume,target=/data,source=${mountCreates[0].name}`,
      );
    },
  );

  check(
    'Container teardown removes the exact owned image-declared volume',
    () => {
      const foreign = spawnSync(
        stubWrapper,
        ['volume', 'create', '--label', 'other=1', 'foreign-data'],
        { encoding: 'utf8', env: baseEnv },
      );
      assert.equal(foreign.status, 0, foreign.stderr);
      clearLog();
      let result = runShim([
        'run',
        '-d',
        '--name',
        'authdb',
        '-v',
        'foreign-data:/foreign',
        'stub/withvolumes:1',
      ]);
      assert.equal(result.status, 0, result.stderr);
      const volumeCreate = readLog().find(
        (call) => call.args[0] === 'volume' && call.args[1] === 'create',
      );
      const owned = volumeCreate.name;
      let state = readStubState();
      const mounts = state.containers.authdb.Mounts.map((mount) => mount.Name);
      assert.ok(mounts.includes(owned));
      assert.ok(mounts.includes('foreign-data'));
      clearLog();
      result = runShim(['rm', '-f', 'authdb']);
      assert.equal(result.status, 0, result.stderr);
      const calls = readLog();
      const rmIndex = calls.findIndex((call) => call.args[0] === 'rm');
      const volumeRmIndex = calls.findIndex(
        (call) => call.args[0] === 'volume' && call.args[1] === 'rm',
      );
      assert.ok(rmIndex >= 0);
      assert.ok(
        volumeRmIndex > rmIndex,
        'volume rm did not run after container rm',
      );
      const removed = calls[volumeRmIndex].args
        .slice(2)
        .filter((token) => !token.startsWith('-'));
      assert.deepEqual(removed, [owned]);
      state = readStubState();
      assert.equal(state.volumes[owned], undefined);
      assert.equal(state.containers.authdb, undefined);
      assert.ok(state.volumes['foreign-data'], 'foreign volume was removed');
    },
  );

  check('Container teardown retries a transient volume removal failure', () => {
    clearLog();
    let result = runShim([
      'run',
      '-d',
      '--name',
      'authdb-retry',
      'stub/withvolumes:1',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const owned = readLog().find(
      (call) => call.args[0] === 'volume' && call.args[1] === 'create',
    ).name;
    clearLog();
    result = runShim(['rm', '-f', 'authdb-retry'], {
      STUB_VOLUME_RM_FAIL_ONCE: owned,
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readLog();
    const volumeRmCalls = calls.filter(
      (call) =>
        call.args[0] === 'volume' &&
        call.args[1] === 'rm' &&
        call.args.includes(owned),
    );
    assert.ok(
      volumeRmCalls.length >= 2,
      `volume rm was not retried: ${JSON.stringify(volumeRmCalls)}`,
    );
    const state = readStubState();
    assert.equal(state.volumes[owned], undefined);
    assert.equal(state.containers['authdb-retry'], undefined);
  });

  check(
    'Interrupted-fixture cleanup removes captured owned volumes by label',
    () => {
      const cleanupState = join(root, 'state-cleanup');
      const cleanupLog = join(root, 'stub-cleanup.log');
      const cleanupStubState = join(root, 'stub-cleanup-state.json');
      writeFileSync(cleanupLog, '');
      writeFileSync(
        cleanupStubState,
        JSON.stringify({
          volumes: {},
          containers: {},
          networks: {},
          images: [],
        }),
      );
      const env = {
        ...baseEnv,
        CC_CI_STATE: cleanupState,
        STUB_LOG: cleanupLog,
        STUB_STATE: cleanupStubState,
      };
      let result = runShim(
        ['run', '-d', '--name', 'interrupted', 'stub/withvolumes:1'],
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      const volumeCreate = readLog(cleanupLog).find(
        (call) => call.args[0] === 'volume' && call.args[1] === 'create',
      );
      const owned = volumeCreate.name;
      for (const [name, labels] of [
        [
          'cc-r7-iv-orphan',
          [
            '--label',
            'cc.card=t_1134f9d7',
            '--label',
            'cc.ci_run=7',
            '--label',
            'cc.ci_job=selftest',
            '--label',
            'cc.ci_anonymous_volume=1',
          ],
        ],
        ['foreign-cleanup', ['--label', 'other=1']],
      ]) {
        const created = spawnSync(
          stubWrapper,
          ['volume', 'create', ...labels, name],
          { encoding: 'utf8', env },
        );
        assert.equal(created.status, 0, created.stderr);
      }
      const stateBefore = readStubState(cleanupStubState);
      assert.ok(stateBefore.volumes[owned]);
      assert.ok(stateBefore.volumes['cc-r7-iv-orphan']);
      writeFileSync(cleanupLog, '');
      result = spawnSync('bash', [cleanupPath], { encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /leftover containers: none/);
      assert.match(result.stdout, /leftover networks: none/);
      assert.match(result.stdout, /leftover volumes: none/);
      assert.match(result.stdout, /leftover images: none/);
      const stateAfter = readStubState(cleanupStubState);
      assert.equal(stateAfter.volumes[owned], undefined);
      assert.equal(stateAfter.volumes['cc-r7-iv-orphan'], undefined);
      assert.equal(stateAfter.containers.interrupted, undefined);
      assert.ok(stateAfter.volumes['foreign-cleanup']);
      for (const captured of [owned, 'cc-r7-iv-orphan']) {
        const inspect = spawnSync(
          stubWrapper,
          ['volume', 'inspect', '--format', '{{json .Labels}}', captured],
          { encoding: 'utf8', env },
        );
        assert.notEqual(
          inspect.status,
          0,
          `captured volume ${captured} still exists`,
        );
      }
    },
  );

  check(
    'Base selection on a branch first push uses the merge base with main',
    () => {
      const fixture = buildReleaseHeadRepo('base-first-push');
      const { result, nxBases } = runSelectBase(fixture.repo, {
        ref: 'refs/heads/codex/card',
        before: '0000000000000000000000000000000000000000',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(nxBases, [fixture.mainCommit]);
    },
  );

  check(
    'Base selection on a branch re-push uses the merge base with main',
    () => {
      const fixture = buildReleaseHeadRepo('base-re-push');
      const { result, nxBases } = runSelectBase(fixture.repo, {
        ref: 'refs/heads/codex/card',
        before: fixture.cardCommit,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(nxBases, [fixture.mainCommit]);
    },
  );

  check(
    'Base selection on a main push keeps the push previous tip and HEAD^ fallback',
    () => {
      const fixture = buildMainPushRepo('base-main-push');
      let run = runSelectBase(fixture.repo, {
        ref: 'refs/heads/main',
        before: fixture.rootCommit,
      });
      assert.equal(run.result.status, 0, run.result.stderr);
      assert.deepEqual(run.nxBases, [fixture.rootCommit]);
      run = runSelectBase(fixture.repo, {
        ref: 'refs/heads/main',
        before: '0000000000000000000000000000000000000000',
      });
      assert.equal(run.result.status, 0, run.result.stderr);
      assert.deepEqual(run.nxBases, [fixture.firstMain]);
    },
  );

  check(
    'Base selection on a branch fails without a merge base with main',
    () => {
      const fixture = buildReleaseHeadRepo('base-no-merge-base');
      const tree = git(fixture.repo, ['rev-parse', 'HEAD^{tree}']);
      const unrelated = git(fixture.repo, [
        'commit-tree',
        tree,
        '-m',
        'unrelated main history',
      ]);
      git(fixture.repo, ['update-ref', 'refs/remotes/origin/main', unrelated]);
      const { result, nxBases } = runSelectBase(fixture.repo, {
        ref: 'refs/heads/codex/card',
        before: '0000000000000000000000000000000000000000',
      });
      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /merge base of HEAD with origin\/main not found/,
      );
      assert.deepEqual(nxBases, []);
    },
  );

  check(
    'Workflow fetches main and selects the base through select-base.sh',
    () => {
      assert.ok(workflowPath, 'ci.yml was not found');
      const workflow = readFileSync(workflowPath, 'utf8');
      assert.match(workflow, /\+refs\/heads\/main:refs\/remotes\/origin\/main/);
      assert.match(
        workflow,
        /run: bash "\$RUNNER_TEMP\/cc-bin\/select-base\.sh"/,
      );
    },
  );

  process.stdout.write(`ci selftest: ${checks.length} checks passed\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
