import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout, clearTimeout } from 'node:timers';

// A node:test limit marks the test failed and aborts the test context signal.
// It does not stop the test function, and the runner waits for that function.
// The bounds below keep a failed run's teardown inside 120 s, so the process
// ends instead of waiting for a call that never settles.
export const teardownBounds = {
  browserMs: 12000,
  serverMs: 8000,
  childGraceMs: 10000,
  childKillMs: 5000,
  clientMs: 8000,
  filesMs: 20000,
  containerMs: 15000,
  networkMs: 15000,
  dockerCallMs: 20000,
};

// The process must end inside this bound after the limit. The teardown keeps
// its own bound, and the hard stop is the last guard.
export const exitBoundMs = 120000;
const teardownBoundMs = exitBoundMs - 10000;

const exceeded = Symbol('bound-exceeded');

/**
 * Build a time limit that the caller clears. The timer stays referenced until
 * it fires or the caller clears it, so the limit is the handle that ends a
 * wait whose work never settles.
 */
const boundTimer = (timeoutMs, value) => {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(value), timeoutMs);
  });
  return { promise, clear: () => clearTimeout(timer) };
};

/** Read the text of an error for a report. */
export const errorText = (error) =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

/**
 * Run one teardown step with a time limit. A step that fails or exceeds its
 * limit is reported and the caller continues. This helper never throws, so one
 * stuck step cannot stop the rest of the teardown.
 */
export async function boundedStep(label, work, timeoutMs, report) {
  const startedAt = Date.now();
  const bound = boundTimer(timeoutMs, exceeded);
  let outcome;
  try {
    outcome = await Promise.race([
      Promise.resolve()
        .then(work)
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        ),
      bound.promise,
    ]);
  } finally {
    bound.clear();
  }
  const elapsedMs = Date.now() - startedAt;
  if (outcome === exceeded) {
    report?.(`${label} exceeded its ${timeoutMs} ms bound; continuing.`, {
      label,
      elapsedMs,
      timeoutMs,
      exceeded: true,
    });
    return { exceeded: true, elapsedMs };
  }
  if (outcome.error) {
    report?.(
      `${label} failed after ${elapsedMs} ms: ${errorText(outcome.error)}`,
      {
        label,
        elapsedMs,
        error: outcome.error,
      },
    );
    return { error: outcome.error, elapsedMs };
  }
  return { value: outcome.value, elapsedMs };
}

/** Run a docker command with a time limit. It never throws; an Error result
 * reports the failure to the caller, as the base teardown collected them. */
export const dockerWithTimeout = (
  args,
  timeoutMs = teardownBounds.dockerCallMs,
) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      args,
      { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' },
      (error) => resolve(error ?? null),
    );
  });

/** Decide whether a child process has ended. */
const childEnded = (child) =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * Wait for a child to end inside a bound. `ended` is created before the read
 * that follows it, so a child that ends between the two reads still answers.
 */
const waitForEnd = async (ended, child, timeoutMs) => {
  if (childEnded(child)) return true;
  const bound = boundTimer(timeoutMs, false);
  try {
    return await Promise.race([ended, bound.promise]);
  } finally {
    bound.clear();
  }
};

/**
 * Stop a child process with a bounded wait. A child that ignores SIGTERM gets
 * SIGKILL after the grace period. The answer reports an end that did not
 * arrive, so the teardown can report it and continue.
 */
export async function stopChild(
  child,
  {
    label = 'child',
    graceMs = teardownBounds.childGraceMs,
    killMs = teardownBounds.childKillMs,
  } = {},
) {
  if (!child || childEnded(child)) return { stopped: true, forced: false };
  // Register the listener before the first read. A child that ends between
  // the read and the signal would otherwise leave a wait with no answer.
  const ended = once(child, 'exit').then(
    () => true,
    () => true,
  );
  if (childEnded(child)) return { stopped: true, forced: false };
  child.kill('SIGTERM');
  if (await waitForEnd(ended, child, graceMs))
    return { stopped: true, forced: false };
  child.kill('SIGKILL');
  if (await waitForEnd(ended, child, killMs))
    return { stopped: true, forced: true };
  return { stopped: false, forced: true, label };
}

/**
 * Own the teardown of one test run.
 *
 * `signal` is the node:test context signal. It aborts when the test reaches
 * its limit. The abort starts the same teardown that the test `finally` runs,
 * so a limit ends the run instead of leaving the process waiting for the
 * pending call. The teardown runs once, each step has a bound, and each step
 * that fails or exceeds its bound is reported. After a failed or aborted run
 * the process exits nonzero once the teardown ends, so a call that never
 * settles cannot hold the runner. A passing run ends naturally.
 */
export class RunLifecycle {
  #label;
  #signal;
  #limitMs;
  #teardown = null;
  #teardownPromise = null;
  #reported = new Set();
  #step = 'startup';
  #abortMessage = null;
  #createdAt = Date.now();
  // running until the test function ends. A passed run ends naturally. A
  // failed run, or a limit that arrives first, exits after the teardown.
  #outcome = 'running';
  #stopping = false;
  #write;

  constructor({
    label,
    signal,
    limitMs,
    write = (text) => process.stderr.write(text),
  }) {
    this.#label = label;
    this.#signal = signal;
    this.#limitMs = limitMs;
    this.#write = write;
  }

  /** Report the check that the test is running, for a failure that has no
   * error text of its own, such as an expired test limit. */
  enter(step) {
    this.#step = step;
  }

  /** The step that ran last, for a report. */
  get step() {
    return this.#step;
  }

  /** Name the teardown that the `finally` block and the abort listener share. */
  bindTeardown(teardown) {
    this.#teardown = teardown;
  }

  /** Print a failure before the teardown, so a step that a job limit ends
   * still shows the failing check. Each message prints once. */
  report(message) {
    if (this.#reported.has(message)) return;
    this.#reported.add(message);
    this.#write(
      `\n${this.#label} failure at step "${this.#step}": ${message}\n`,
    );
  }

  /**
   * Mark the run as failed. A failed run exits nonzero after its teardown,
   * because a bounded step can leave the call that never settled: the bound
   * ends the wait, not the handle behind it.
   */
  fail() {
    if (this.#outcome === 'running') this.#outcome = 'failed';
  }

  /**
   * End the test function. A passing run ends naturally: node:test aborts
   * the context signal when the function settles, and that abort is not a
   * limit. A failed run, or a limit that arrived while the finally block
   * already awaited the teardown, exits nonzero after the teardown.
   */
  async finish() {
    if (this.#outcome === 'running') this.#outcome = 'passed';
    if (this.#outcome === 'passed') return;
    await this.hardStop(this.#outcome);
  }

  /** Start the abort watch. The node:test limit aborts the context signal. */
  watch() {
    if (!this.#signal) return;
    if (this.#signal.aborted) {
      this.#onAbort();
      return;
    }
    this.#signal.addEventListener('abort', () => this.#onAbort(), {
      once: true,
    });
  }

  #onAbort() {
    // The runner aborts the signal when the test function settles. Only an
    // abort before the end of the run is a limit that must end the process.
    // A run that already failed still exits through finish() after its
    // teardown, so this abort does not change its outcome.
    if (this.#outcome !== 'running') return;
    this.#outcome = 'limit';
    const limit = Number.isFinite(this.#limitMs)
      ? `${this.#limitMs} ms`
      : 'unlimited';
    this.#abortMessage = `the ${limit} test limit expired`;
    // The signal also aborts when the runner cancels the test for another
    // reason. The report names the reason and the elapsed time, so the next
    // failure separates an expired limit from a cancelled run.
    const reason = this.#signal?.reason;
    this.report(
      `${this.#abortMessage} after ${Date.now() - this.#createdAt} ms (signal reason: ${reason?.name ?? 'none'}: ${reason?.message ?? 'none'}); starting the teardown and the process exit.`,
    );
    void this.teardown('limit')
      .then(() => this.hardStop('limit'))
      .catch((error) => {
        this.report(`the teardown failed: ${errorText(error)}`);
        this.hardStop('limit');
      });
  }

  /** Run the teardown once. Every step keeps its own bound. */
  teardown(reason = 'finally') {
    if (this.#teardownPromise) return this.#teardownPromise;
    this.#teardownPromise = (async () => {
      if (!this.#teardown) return { skipped: true };
      return await boundedStep(
        `teardown (${reason})`,
        () =>
          this.#teardown((label, work, timeoutMs) =>
            boundedStep(label, work, timeoutMs, (message) =>
              this.report(message),
            ),
          ),
        teardownBoundMs,
        (message) => this.report(message),
      );
    })();
    return this.#teardownPromise;
  }

  /** End the process after a failed or aborted run. The stdout and stderr
   * writes finish first, so the step log keeps the failure text and the
   * reports. A passing run never reaches this guard. */
  async hardStop(reason) {
    if (this.#outcome === 'passed') return;
    if (this.#stopping) return;
    this.#stopping = true;
    const bound = boundTimer(1000, null);
    try {
      await Promise.race([this.#flush(), bound.promise]);
    } finally {
      bound.clear();
    }
    process.exit(1);
  }

  #flush() {
    return new Promise((resolve) => {
      let pending = 2;
      const done = () => {
        pending -= 1;
        if (pending === 0) resolve();
      };
      process.stdout.write('', done);
      process.stderr.write('', done);
    });
  }

  /** The message of the limit failure, for a caller that writes its own report. */
  get abortMessage() {
    return this.#abortMessage;
  }
}
