#!/usr/bin/env node
/**
 * Run the scripted review walk against the running mock review stack, then report each step.
 *
 *   npm exec -- nx run frontend-e2e:client-review-walk
 *   npm exec -- nx run frontend-e2e:client-review-walk -- --grep FS-10
 *
 * The runner starts no stack. It reads the five `CC_*` variables of the start banner, checks the
 * app and the control API, then runs Playwright with `playwright.walk.config.mts`.
 *
 * Exit 0: every selected step passed.
 * Exit 1: a step failed or did not run, no step matched, or Playwright wrote no result.
 * Exit 2: a check before the run failed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The variable names of the stack, with the banner line a caller copies them from. */
export const VARIABLES = {
  url: { name: 'CC_REVIEW_URL', banner: 'Client review:' },
  controlPort: { name: 'CC_MOCK_CONTROL_PORT', banner: 'Mock control URL:' },
  keyFile: {
    name: 'CC_MOCK_KEY_FILE',
    banner: 'Mock service-account file to import:',
  },
  adminEmail: { name: 'CC_MOCK_ADMIN_EMAIL', banner: 'Delegated admin email:' },
  shots: { name: 'CC_WALK_SHOTS', banner: 'none' },
};

/** The start command that prints the banner. */
export const START = 'npm exec -- nx run api-e2e:client-review-mock';

/** The result value of a step that Playwright reported. */
const PASS = 'PASS';
const FAIL = 'FAIL';
const NOT_RUN = 'NOT RUN';

/** The hosts a walk accepts. Any other host could be a real installation. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/** The repository root of this file. */
export function repositoryRoot(from = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(from)), '..');
}

/** The UTC folder name of a run. */
export function runStamp(now = new Date()) {
  return now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/:/g, '-');
}

/** The arguments after `--`. It refuses a retry count and an unknown argument. */
export function parseArguments(argv = process.argv.slice(2)) {
  const options = { grep: '', reportOnly: false, help: false, passThrough: [] };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--') continue;
    if (value === '--report-only') options.reportOnly = true;
    else if (value === '--help' || value === '-h') options.help = true;
    else if (value === '--grep') options.grep = argv[++index] ?? '';
    else if (value.startsWith('--grep='))
      options.grep = value.slice('--grep='.length);
    else if (value === '--retries' || value.startsWith('--retries='))
      throw new Error('The walk runs each step once. A retry hides a failure.');
    else if (value.startsWith('-'))
      throw new Error(`Unknown argument: ${value}`);
    else options.passThrough.push(value);
  }
  return options;
}

/** The five values of one run, or the errors that stop it. */
export function readEnvironment(env = process.env) {
  const errors = [];
  const raw = (name) => (env[name] ?? '').trim();

  const url = raw(VARIABLES.url.name);
  let origin = '';
  if (!url)
    errors.push(
      `${VARIABLES.url.name} is empty. Copy the "${VARIABLES.url.banner}" line.`,
    );
  else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:')
        errors.push(
          `${VARIABLES.url.name} must name https. A walk against another scheme is not the review stack.`,
        );
      else if (!LOOPBACK.has(parsed.hostname))
        errors.push(
          `${VARIABLES.url.name} must name 127.0.0.1 or localhost. A walk against another host sends Refresh calls to a real Google customer.`,
        );
      else origin = parsed.origin;
    } catch {
      errors.push(
        `${VARIABLES.url.name} is not an address. Copy the "${VARIABLES.url.banner}" line.`,
      );
    }
  }

  const port = raw(VARIABLES.controlPort.name);
  if (!port)
    errors.push(
      `${VARIABLES.controlPort.name} is empty. Copy the port at the end of the "${VARIABLES.controlPort.banner}" line. An empty port sends the call to the real Google.`,
    );
  else if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    errors.push(
      `${VARIABLES.controlPort.name} must hold the port digits only. Copy the "${VARIABLES.controlPort.banner}" line.`,
    );

  const keyFile = raw(VARIABLES.keyFile.name);
  if (!keyFile)
    errors.push(
      `${VARIABLES.keyFile.name} is empty. Copy the "${VARIABLES.keyFile.banner}" line.`,
    );
  const adminEmail = raw(VARIABLES.adminEmail.name);
  if (!adminEmail)
    errors.push(
      `${VARIABLES.adminEmail.name} is empty. Copy the "${VARIABLES.adminEmail.banner}" line.`,
    );

  const shots = raw(VARIABLES.shots.name);
  return {
    errors,
    origin,
    controlPort: port,
    keyFile,
    adminEmail,
    shots: shots ? path.resolve(repositoryRoot(), shots) : '',
  };
}

/** The step ID of a title, for example FS-05. */
export function stepId(title) {
  const match = /^([A-Z]{2}-\d{2})\b/.exec(title ?? '');
  return match ? match[1] : '--';
}

/** The title without its step ID. */
export function stepTitle(title) {
  return (title ?? '').replace(/^[A-Z]{2}-\d{2}\s*/, '');
}

/** The first line of the first error of a result. */
export function firstError(result) {
  const errors = result?.errors ?? [];
  const message = errors[0]?.message ?? '';
  return String(message).split('\n')[0].trim();
}

/** File suffixes that the report shows, so a domain pattern leaves a file name alone. */
const FILE_SUFFIXES = new Set([
  'png',
  'jpg',
  'jpeg',
  'ts',
  'mts',
  'mjs',
  'cjs',
  'js',
  'json',
  'md',
  'html',
  'css',
  'yaml',
  'yml',
  'csv',
  'txt',
  'log',
  'sh',
]);

/**
 * Remove a customer ID, a domain, an email address, and an absolute path from one diagnostic line.
 *
 * The report holds no tenant value, so a step error cannot carry one into `REPORT.md`. The exact
 * values of the running stack go first, then the patterns cover a value that a step invented.
 */
export function redactDiagnostics(text, values = []) {
  let answer = String(text ?? '');
  for (const value of values) {
    if (!value) continue;
    const escaped = String(value)
      .split('.')
      .join('[.]')
      .split('+')
      .join('[+]')
      .split('-')
      .join('[-]');
    answer = answer.replace(new RegExp(escaped, 'gi'), '[tenant]');
  }
  return (
    answer
      .replace(/\bC0[0-9A-Za-z]{5,}\b/g, '[customer]')
      .replace(
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g,
        '[email]',
      )
      // A domain has two or more labels. A file name keeps its suffix, because the report lists
      // screenshots and result files.
      .replace(
        /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}\b/g,
        (match) =>
          FILE_SUFFIXES.has(
            match.slice(match.lastIndexOf('.') + 1).toLowerCase(),
          )
            ? match
            : '[domain]',
      )
      .replace(/(^|\s)\/(?:home|mnt|Users|root)\/[^\s]*/g, '$1[path]')
  );
}

/** One row per step of a Playwright JSON report, in step order. */
export function stepRows(report) {
  const rows = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const results = test.results ?? [];
        const last = results[results.length - 1];
        const status = last?.status ?? 'skipped';
        rows.push({
          id: stepId(spec.title),
          title: stepTitle(spec.title),
          status,
          result:
            status === 'passed'
              ? PASS
              : status === 'skipped' || !last
                ? NOT_RUN
                : FAIL,
          expected: false,
          seconds:
            Math.round(
              results.reduce((sum, item) => sum + (item.duration ?? 0), 0) /
                100,
            ) / 10,
          error: firstError(last),
          shots: [],
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);
  return rows.sort((left, right) => left.id.localeCompare(right.id));
}

/** The screenshots of one step, by file name. A shot older than the run does not belong to it. */
export function shotsOf(folder, id, since) {
  if (!folder || !existsSync(folder)) return [];
  const floor = since ? since.getTime() : 0;
  return readdirSync(folder)
    .filter((name) => name.startsWith(`${id}-`) && name.endsWith('.png'))
    .filter((name) => {
      if (!floor) return true;
      try {
        return statSync(path.join(folder, name)).mtimeMs >= floor;
      } catch {
        return false;
      }
    })
    .sort();
}

/** The summary line of a report, which reads PASS only when every selected step passed. */
export function summary(rows) {
  const passed = rows.filter((row) => row.result === PASS).length;
  const failed = rows.filter((row) => row.result === FAIL).length;
  const notRun = rows.filter((row) => row.result === NOT_RUN).length;
  const ok = rows.length > 0 && passed === rows.length;
  return { passed, failed, notRun, ok, text: ok ? PASS : FAIL };
}

/** The exit code of a finished selection. */
export function exitCode(totals) {
  return totals.ok ? 0 : 1;
}

/**
 * Read the result file of one run.
 *
 * A missing, stale, or unreadable file is not a result. The answer holds no rows and a note, so
 * the report states the failure and the command exits 1.
 */
export function collectResults(folder, startedAt, childStatus) {
  const file = path.join(folder, 'results.json');
  if (!existsSync(file))
    return {
      rows: [],
      note: `Playwright exited ${String(childStatus)} and wrote no result file at ${file}.`,
    };
  try {
    if (statSync(file).mtimeMs < startedAt.getTime())
      return {
        rows: [],
        note: 'The result file is older than this run. Its steps do not belong to this run.',
      };
    const report = JSON.parse(readFileSync(file, 'utf8'));
    const rows = stepRows(report).map((row) => ({
      ...row,
      shots: shotsOf(folder, row.id, startedAt),
    }));
    return { rows, note: '' };
  } catch (error) {
    return {
      rows: [],
      note: `The result file is not readable: ${(error && error.message) || error}.`,
    };
  }
}

/** The report of one run, as markdown. */
export function formatReport(context) {
  const {
    rows,
    summary: totals,
    head,
    startedAt,
    endedAt,
    wallSeconds,
  } = context;
  const lines = [];
  lines.push('# Review walk');
  lines.push('');
  lines.push(`- Result: ${totals.text}`);
  lines.push(`- Head: ${head}`);
  lines.push(`- Start: ${startedAt}`);
  lines.push(`- End: ${endedAt}`);
  lines.push(`- Wall time: ${wallSeconds} s`);
  if (context.mock) lines.push(`- Mock: ${context.mock}`);
  lines.push(
    `- Steps: ${rows.length}. PASS ${totals.passed}. FAIL ${totals.failed}. NOT RUN ${totals.notRun}.`,
  );
  if (context.grep) lines.push(`- Selection: ${context.grep}`);
  if (context.note)
    lines.push(
      `- Note: ${redactDiagnostics(context.note, context.redactions)}`,
    );
  lines.push('');
  lines.push('| Step | Result | Seconds | Title | Screenshots |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const row of rows)
    lines.push(
      `| ${row.id} | ${row.result} | ${row.seconds.toFixed(1)} | ${row.title.replace(/\|/g, '\\|')} | ${row.shots.length ? row.shots.join(' ') : '-'} |`,
    );
  const failures = rows.filter((row) => row.result === FAIL);
  if (failures.length) {
    lines.push('');
    lines.push('## Failures');
    for (const row of failures) {
      lines.push('');
      lines.push(`### ${row.id} ${row.title}`);
      lines.push('');
      lines.push(
        redactDiagnostics(row.error, context.redactions) || 'No message.',
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** The head commit of the repository. */
function headCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repositoryRoot(),
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

/** Ask one address for a JSON answer. */
async function readJson(address, timeoutMs) {
  const response = await fetch(address, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = (await response.text()).trim();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Check the app and the control API before any browser starts. */
export async function checkStack(environment) {
  // The review stack serves a self-signed certificate on a loopback address, and Playwright
  // accepts it through `ignoreHTTPSErrors`. The Node fetch of this check needs the same trust.
  if (environment.origin.startsWith('https:'))
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  const failures = [];
  const redactions = [];
  try {
    const app = await readJson(`${environment.origin}/api/application`, 30_000);
    if (app.status !== 200)
      failures.push(`GET /api/application answered ${app.status}.`);
  } catch (error) {
    failures.push(`GET /api/application failed: ${error?.message ?? error}`);
  }
  let mock = '';
  const control = `http://127.0.0.1:${environment.controlPort}`;
  try {
    const health = await readJson(`${control}/health`, 10_000);
    if (health.status !== 200 || health.body?.status !== 'ok')
      failures.push(
        `The control API health answered ${health.status} with ${health.body?.status}.`,
      );
    else {
      const parts = [];
      let version = health.body?.version ? String(health.body.version) : '';
      let tier = health.body?.tier ? String(health.body.tier) : '';
      try {
        const info = await readJson(`${control}/info`, 10_000);
        if (info.status === 200 && info.body?.version)
          version = String(info.body.version);
      } catch {
        // The control API does not answer /info. The health answer stands.
      }
      try {
        const domains = await readJson(`${control}/domains`, 10_000);
        const found = Array.isArray(domains.body) ? domains.body[0] : null;
        const reported = found?.spec?.tier;
        if (reported) tier = String(reported);
        for (const value of [
          found?.customerId,
          found?.adminEmail,
          found?.primaryDomain,
          found?.domain,
          found?.spec?.primaryDomain,
          found?.spec?.domain,
        ])
          if (value) redactions.push(String(value));
      } catch {
        // The control API does not answer /domains. The health answer stands.
      }
      if (version) parts.push(version);
      if (tier) parts.push(`tier ${tier}`);
      mock = parts.join(', ');
    }
  } catch (error) {
    failures.push(`The control API health failed: ${error?.message ?? error}`);
  }
  return { failures, mock, redactions };
}

/** Print the report and answer the exit code. */
function writeReport(context) {
  const report = formatReport(context);
  const folder = context.folder;
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'REPORT.md'), report);
  process.stdout.write(
    `${report}\nReport: ${path.join(folder, 'REPORT.md')}\n`,
  );
  return exitCode(context.summary);
}

async function main(argv) {
  const options = parseArguments(argv);
  if (options.help) {
    process.stdout.write(
      'Usage: node frontend-e2e/client-review-walk.mjs [--grep ID] [--report-only]\n',
    );
    return 0;
  }

  const environment = readEnvironment();
  if (environment.errors.length) {
    for (const error of environment.errors) process.stderr.write(`${error}\n`);
    process.stderr.write(
      `Start the stack with ${START}, then copy its banner values.\n`,
    );
    return 2;
  }

  const folder =
    environment.shots ||
    path.join(repositoryRoot(), 'dist/client-review-walk', runStamp());
  if (options.reportOnly) {
    const results = path.join(folder, 'results.json');
    if (!existsSync(results)) {
      process.stderr.write(
        `No result file at ${results}. Run the walk first.\n`,
      );
      return 2;
    }
    const report = JSON.parse(readFileSync(results, 'utf8'));
    const rows = stepRows(report).map((row) => ({
      ...row,
      shots: shotsOf(folder, row.id),
    }));
    return writeReport({ ...reportContext(folder, rows) });
  }

  const startedAt = new Date();
  const check = await checkStack(environment);
  if (check.failures.length) {
    for (const failure of check.failures) process.stderr.write(`${failure}\n`);
    process.stderr.write(
      `Start the stack with ${START}, then copy its banner values.\n`,
    );
    return 2;
  }

  // A result or a screenshot of an earlier run must never describe this run.
  const results = path.join(folder, 'results.json');
  rmSync(results, { force: true });
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(folder))
    if (/^[A-Z]{2}-\d{2}-.*\.png$/.test(name))
      rmSync(path.join(folder, name), { force: true });

  const args = [
    path.join('node_modules', '@playwright', 'test', 'cli.js'),
    'test',
    '--config',
    path.join('frontend-e2e', 'playwright.walk.config.mts'),
    '--project=chromium',
  ];
  if (options.grep) args.push('--grep', options.grep);
  const run = spawnSync(process.execPath, args, {
    cwd: repositoryRoot(),
    stdio: 'inherit',
    env: { ...process.env, CC_WALK_SHOTS: folder },
  });
  if (run.error) throw run.error;

  const collected = collectResults(folder, startedAt, run.status);
  const endedAt = new Date();
  const context = {
    folder,
    rows: collected.rows,
    note: collected.note,
    summary: summary(collected.rows),
    head: headCommit(),
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    wallSeconds: Math.round((endedAt - startedAt) / 1000),
    mock: check.mock,
    grep: options.grep,
    redactions: check.redactions,
  };
  writeReport(context);
  const ok =
    collected.rows.length > 0 && context.summary.ok && (run.status ?? 1) === 0;
  return ok ? 0 : 1;
}

/** The report context of a run that reads an earlier result file. */
function reportContext(folder, rows) {
  return {
    folder,
    rows,
    note: '',
    summary: summary(rows),
    head: headCommit(),
    startedAt: 'unknown',
    endedAt: 'unknown',
    wallSeconds: 0,
    mock: '',
    grep: '',
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error?.message ?? error}\n`);
      process.exitCode = 1;
    });
}
