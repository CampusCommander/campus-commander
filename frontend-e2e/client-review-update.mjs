#!/usr/bin/env node
/**
 * Run the Update device completion checks against the production-U6 review runtime.
 *
 * The command starts `api-e2e:client-review-mock` when no review environment is running,
 * waits for a runtime record that this run wrote, then runs
 * `frontend-e2e/src/device-update-u6-review.spec.ts` with the review Playwright
 * configuration and the Chromium project. Neither the API nor the
 * device stream is intercepted: preview, targets, confirmation, the durable job, the worker,
 * settlement, the device stream, and the inventory read are the application's own paths.
 * Google stays simulated by the Admin SDK mock.
 *
 * The command stops the review environment that it started. It reports only the containers
 * that this run's environment created and leaves every other container alone.
 *
 * Environment:
 * - `CC_REVIEW_URL` uses a running review environment instead of starting one.
 * - `CC_MOCK_TIER` picks the mock tier for a new environment (default `small`).
 * - `CC_MOCK_DELAYS` keeps or removes the modeled Google latency (default `off`).
 * - `EVIDENCE_DIR` sets where the spec saves its screenshots.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const runtimeFile = path.join(root, 'dist/client-review/runtime.json');
const logFile = path.join(root, 'dist/client-review/update-run.log');
const spec = 'src/device-update-u6-review.spec.ts';
const evidenceDir =
  process.env.EVIDENCE_DIR ?? path.join(root, 'dist/e2e-evidence/u6-review');
const nx = path.join(root, 'node_modules/nx/dist/bin/nx.js');

/** The file system calls of the runtime record. A test supplies its own. */
const fileSystem = { exists: existsSync, stat, readFile };

/** One review runtime record, as `api-e2e:client-review-mock` writes it. */
export async function readRuntime(file = runtimeFile, files = fileSystem) {
  const value = JSON.parse(await files.readFile(file, 'utf8'));
  if (value.googleServices !== 'admin-sdk-mock')
    throw new Error(
      `${file} names ${value.googleServices}; client-review-mock is required.`,
    );
  return value;
}

/** Answer whether an origin serves the application health route. */
function reachable(url) {
  return new Promise((resolve) => {
    const target = new URL('/api/application', url);
    const call = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'GET',
        rejectUnauthorized: false,
        timeout: 4000,
      },
      (response) => {
        response.resume();
        resolve(response.statusCode !== undefined);
      },
    );
    call.on('error', () => resolve(false));
    call.on('timeout', () => {
      call.destroy();
      resolve(false);
    });
    call.end();
  });
}

/**
 * The runtime record that this run's environment wrote after the start and that answers.
 * A record that existed before the start never qualifies, even when it holds a URL.
 */
export async function waitForRuntime(timeoutMs, startedAt, options = {}) {
  const files = options.fileSystem ?? fileSystem;
  const answers = options.reachable ?? reachable;
  const now = options.now ?? Date.now;
  const pause =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const file = options.file ?? runtimeFile;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (files.exists(file)) {
      try {
        const written = (await files.stat(file)).mtimeMs;
        const value = await readRuntime(file, files);
        if (written > startedAt && value.url && (await answers(value.url)))
          return value;
      } catch {
        // The harness writes the file once; a partial read means it is still starting.
      }
    }
    await pause(500);
  }
  throw new Error(
    `The review environment did not report a runtime within ${Math.round(
      timeoutMs / 1000,
    )} seconds. See ${options.logFile ?? logFile}.`,
  );
}

/**
 * The record of a review environment that another command started, when it answers.
 * This path keeps an environment that was already running before this run.
 */
export async function findRunningRuntime(options = {}) {
  const files = options.fileSystem ?? fileSystem;
  const answers = options.reachable ?? reachable;
  const file = options.file ?? runtimeFile;
  if (!files.exists(file)) return null;
  const value = await readRuntime(file, files);
  return value.url && (await answers(value.url)) ? value : null;
}

/** The runtime of a `CC_REVIEW_URL` origin that answers. */
export async function runtimeFromUrl(url, answers = reachable) {
  if (!(await answers(url)))
    throw new Error(`${url} does not answer /api/application.`);
  return { url };
}

/** Stop one child, and report whether it ended. */
function stop(child, timeoutMs = 180_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
    child.kill('SIGTERM');
  });
}

function run(args, environment) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [nx, ...args], {
      cwd: root,
      env: environment,
      stdio: 'inherit',
    });
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** The running container names, or null when Docker does not answer. */
function dockerNames() {
  const result = spawnSync('docker', ['ps', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout : null;
}

/** The phase-2 review containers in a `docker ps` name listing. */
export function reviewContainers(listing) {
  if (listing === null || listing === undefined) return [];
  return listing
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => name.startsWith('cc-phase2-'));
}

/** The containers that appeared after the start. None of them belongs to another run. */
export function newContainers(before, after) {
  return after.filter((name) => !before.includes(name));
}

/** Report each container that this run created, and fail a passing run. */
export function reportLeftovers(
  code,
  before,
  after,
  write = (text) => process.stderr.write(text),
) {
  const leftover = newContainers(before, after);
  if (!leftover.length) return code;
  write(
    `Review containers remain: ${leftover.join(', ')}. Remove them with docker rm -f.\n`,
  );
  return code === 0 ? 1 : code;
}

/** The `frontend-e2e:e2e` arguments of the Update device review spec. */
export function specArguments() {
  return [
    'run',
    'frontend-e2e:e2e',
    '--skip-nx-cache',
    // The review runtime serves the built frontend; no dev server is needed.
    '--excludeTaskDependencies',
    `--args=${spec} --project=chromium --workers=1 --retries=0 --config=playwright.review.config.mts`,
  ];
}

async function main() {
  let review = null;
  let before = [];
  let exitCode = 1;
  try {
    await mkdir(path.dirname(logFile), { recursive: true });
    await mkdir(evidenceDir, { recursive: true });

    let runtime;
    if (process.env.CC_REVIEW_URL) {
      runtime = await runtimeFromUrl(process.env.CC_REVIEW_URL);
      process.stdout.write(
        `Using the running review environment at ${runtime.url}.\n`,
      );
    } else if ((runtime = await findRunningRuntime())) {
      process.stdout.write(
        `Using the running review environment at ${runtime.url}.\n`,
      );
    } else {
      const output = [];
      before = reviewContainers(dockerNames());
      const startedAt = Date.now();
      review = spawn(
        process.execPath,
        [nx, 'run', 'api-e2e:client-review-mock', '--skip-nx-cache'],
        {
          cwd: root,
          env: {
            ...process.env,
            CC_MOCK_TIER: process.env.CC_MOCK_TIER ?? 'small',
            CC_MOCK_DELAYS: process.env.CC_MOCK_DELAYS ?? 'off',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const collect = (bytes) => {
        output.push(bytes.toString());
        process.stdout.write(bytes);
      };
      review.stdout.on('data', collect);
      review.stderr.on('data', collect);
      process.stdout.write('Starting the review environment…\n');
      runtime = await waitForRuntime(900_000, startedAt);
      await writeFile(logFile, output.join(''), 'utf8');
      process.stdout.write(
        `Client review: ${runtime.url} · ${runtime.googleBackend ?? 'admin-sdk-mock'} · ${runtime.tier ?? 'unknown'} · ${runtime.deviceCount ?? '?'} devices\n`,
      );
    }

    exitCode = await run(specArguments(), {
      ...process.env,
      BASE_URL: runtime.url,
      CC_U6_REVIEW: '1',
      EVIDENCE_DIR: evidenceDir,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    exitCode = 1;
  } finally {
    if (review) {
      const stopped = await stop(review);
      if (!stopped)
        process.stderr.write(
          'The review environment did not stop within 180 seconds.\n',
        );
      exitCode = reportLeftovers(
        exitCode,
        before,
        reviewContainers(dockerNames()),
      );
    }
    process.stdout.write(
      exitCode === 0
        ? `Update device completion checks passed. Screenshots: ${evidenceDir}\n`
        : 'Update device completion checks failed.\n',
    );
  }
  return exitCode;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error?.message ?? error}\n`);
      process.exitCode = 1;
    });
}
