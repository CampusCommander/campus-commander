import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  RunLifecycle,
  boundedStep,
  errorText,
  stopChild,
} from './run-lifecycle.mjs';

const fixture = join(import.meta.dirname, 'run-lifecycle-exit.fixture.mjs');
const failureFixture = join(
  import.meta.dirname,
  'run-lifecycle-failure.fixture.mjs',
);
const finallyLimitFixture = join(
  import.meta.dirname,
  'run-lifecycle-finally-limit.fixture.mjs',
);
const normalFixture = join(
  import.meta.dirname,
  'run-lifecycle-normal.fixture.mjs',
);

/** Run a fixture test file and collect its answer. */
const runFixture = (fixturePath = fixture, nodeFlags = []) => {
  // A test-runner child inherits NODE_TEST_CONTEXT. The fixture is a separate
  // run, so it must start without the parent's runner context.
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--test', ...nodeFlags, fixturePath], {
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (bytes) => {
    output += bytes;
  });
  child.stderr.on('data', (bytes) => {
    output += bytes;
  });
  return { child, output: () => output };
};

/**
 * Wait for a fixture child with a parent-owned watchdog. The fixture keeps a
 * live handle, so a suppressed exit guard leaves the child running. The
 * watchdog ends that child and the caller asserts a bounded failure instead
 * of waiting for the suite limit.
 */
const exitWithin = async (child, output, deadlineMs) => {
  const startedAt = Date.now();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, deadlineMs);
  try {
    const [code, signal] = await once(child, 'exit');
    return {
      code,
      signal,
      elapsedMs: Date.now() - startedAt,
      timedOut,
      text: output(),
    };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The node flags of an integration target. The timeout test launches the
 * fixture with these flags, so a flag that ends the process before the
 * teardown fails the test.
 */
const targetNodeFlags = (target) => {
  const project = JSON.parse(
    readFileSync(join(import.meta.dirname, 'project.json'), 'utf8'),
  );
  const command = project.targets?.[target]?.options?.command;
  assert.equal(typeof command, 'string', `${target} has no command`);
  const parts = command.split(/\s+/);
  const testIndex = parts.indexOf('--test');
  assert.ok(testIndex >= 0, `${target} does not run node --test`);
  return parts.slice(testIndex + 1).filter((part) => part.startsWith('--'));
};

test('a run that reaches its limit runs the teardown and ends nonzero inside the exit bound', async () => {
  const startedAt = Date.now();
  const { child, output } = runFixture();
  const [code] = await once(child, 'exit');
  const elapsedMs = Date.now() - startedAt;
  assert.equal(code, 1, output());
  // The fixture limit is 500 ms. The exit bound of the harness is 120 s; this
  // keeps a wide margin and still catches a process that never ends.
  assert.ok(elapsedMs < 120000, `the process ran ${elapsedMs} ms`);
  const text = output();
  assert.match(
    text,
    /failure at step "fixture-check": the 500 ms test limit expired/,
  );
  assert.match(text, /browser close exceeded its 300 ms bound; continuing\./);
  assert.match(text, /fixture teardown continued/);
});

test('the integration targets launch the run without a flag that skips the timeout teardown', async () => {
  for (const target of ['auth-image-integration', 'phase3-auth-integration']) {
    const flags = targetNodeFlags(target);
    assert.equal(
      flags.includes('--test-force-exit'),
      false,
      `${target} must let the timeout teardown finish before the process exits`,
    );
    const startedAt = Date.now();
    const { child, output } = runFixture(fixture, flags);
    const [code] = await once(child, 'exit');
    const elapsedMs = Date.now() - startedAt;
    assert.equal(code, 1, output());
    assert.ok(elapsedMs < 120000, `${target} ran ${elapsedMs} ms`);
    const text = output();
    assert.match(
      text,
      /failure at step "fixture-check": the 500 ms test limit expired/,
    );
    assert.match(text, /browser close exceeded its 300 ms bound; continuing\./);
    assert.match(text, /fixture teardown continued/);
  }
});

test('a run that fails early exits nonzero after its teardown despite a live handle', async () => {
  const startedAt = Date.now();
  const { child, output } = runFixture(failureFixture);
  const [code] = await once(child, 'exit');
  const elapsedMs = Date.now() - startedAt;
  assert.equal(code, 1, output());
  assert.ok(elapsedMs < 20000, `the process ran ${elapsedMs} ms`);
  const text = output();
  assert.match(text, /fixture failure: the settings field is missing/);
  assert.match(text, /browser close exceeded its 50 ms bound; continuing\./);
  assert.match(text, /fixture failure teardown continued/);
});

test(
  'a limit that arrives while the finally block awaits the teardown still ends the process',
  { timeout: 30000 },
  async () => {
    const { child, output } = runFixture(finallyLimitFixture);
    const result = await exitWithin(child, output, 8000);
    assert.equal(
      result.timedOut,
      false,
      `the process stayed alive ${result.elapsedMs} ms with a live handle: ${result.text}`,
    );
    assert.equal(result.code, 1, result.text);
    assert.ok(
      result.elapsedMs < 8000,
      `the process ran ${result.elapsedMs} ms`,
    );
    assert.match(
      result.text,
      /failure at step "fixture-finally-check": the 500 ms test limit expired/,
    );
    assert.match(
      result.text,
      /browser close exceeded its 1500 ms bound; continuing\./,
    );
    assert.match(result.text, /fixture finally teardown continued/);
  },
);

test('a run that finishes on its own ends with the code of its test, not a forced failure', async () => {
  const { child, output } = runFixture(normalFixture);
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output());
  assert.doesNotMatch(output(), /starting the teardown and the process exit/);
});

test('a teardown step keeps its own bound and the next step still runs', async () => {
  const reports = [];
  const step = (label, work, timeoutMs) =>
    boundedStep(label, work, timeoutMs, (message, detail) =>
      reports.push({ message, detail }),
    );
  const teardown = await boundedStep(
    'teardown (test)',
    async () => [
      await step('never settles', () => new Promise(() => undefined), 50),
      await step('runs after the bound', async () => 'done', 50),
    ],
    5000,
    (message, detail) => reports.push({ message, detail }),
  );
  assert.equal(teardown.exceeded, undefined);
  assert.equal(teardown.value[0].exceeded, true);
  assert.equal(teardown.value[1].value, 'done');
  assert.match(reports[0].message, /never settles exceeded its 50 ms bound/);
  assert.equal(reports[0].detail.exceeded, true);
});

test('a teardown step that throws is reported and does not stop the teardown', async () => {
  const reports = [];
  const step = (label, work, timeoutMs) =>
    boundedStep(label, work, timeoutMs, (message) => reports.push(message));
  const teardown = await boundedStep(
    'teardown (test)',
    async () => {
      await step(
        'docker removal',
        async () => {
          throw new Error('cannot remove the container');
        },
        1000,
      );
      return await step('network removal', async () => 'removed', 1000);
    },
    5000,
    (message) => reports.push(message),
  );
  assert.equal(teardown.value.value, 'removed');
  assert.match(
    reports.join('\n'),
    /docker removal failed .*cannot remove the container/,
  );
});

test('the teardown runs once when the limit and the finally block both ask', async () => {
  const lifecycle = new RunLifecycle({
    label: 'test-run',
    signal: null,
    limitMs: 1000,
  });
  let runs = 0;
  lifecycle.bindTeardown(async () => {
    runs += 1;
    return 'done';
  });
  const [first, second] = await Promise.all([
    lifecycle.teardown('limit'),
    lifecycle.teardown('finally'),
  ]);
  assert.equal(runs, 1);
  assert.equal(first.value, 'done');
  assert.equal(second.value, 'done');
  assert.equal(lifecycle.teardown('again'), lifecycle.teardown('again'));
});

test('a child that ignores SIGTERM gets SIGKILL and the stop reports it', async () => {
  // The child installs a SIGTERM handler that does not exit, and it reports
  // that the handler is in place before the test signals it.
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await once(child.stdout, 'data');
  const result = await stopChild(child, {
    label: 'ignoring child',
    graceMs: 100,
    killMs: 5000,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.forced, true);
  assert.equal(child.signalCode, 'SIGKILL');
});

test('a child that ends before the stop is not signalled again', async () => {
  const child = spawn('sh', ['-c', 'exit 0'], { stdio: 'ignore' });
  await once(child, 'exit');
  const result = await stopChild(child, {
    label: 'ended child',
    graceMs: 100,
    killMs: 100,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.forced, false);
});

test('a failure report keeps the error text of an assertion', () => {
  const error = new Error('the settings field is missing');
  assert.match(errorText(error), /the settings field is missing/);
  assert.equal(errorText('plain text'), 'plain text');
});
