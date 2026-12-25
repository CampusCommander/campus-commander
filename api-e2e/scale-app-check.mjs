/**
 * Check Campus Commander with the scale domain behind the read gate: the syncs, the data, the
 * memory, and the speed. The mode `read-gate` of auth.test.mjs starts it.
 * The steps and the limits are in docs/testing/scale-app-check.md.
 *
 * In a live run the local database holds real accounts. This file prints counts and times only. An
 * error names its step, a status, and a code. No step saves a screenshot, a trace, or a video, and
 * no step calls a write route. The writes of the rehearsal are in scale-app-check-rehearsal.mjs.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { MOCK_GOOGLE_HOSTS } from './admin-sdk-mock-fixture.mjs';
import {
  cleanRecord,
  cpuModelName,
  reviewSession,
  summarize,
} from './entity-kit-timing.mjs';
import { startReadGate } from './google-read-gate-fixture.mjs';

await import('../libs/application-contracts/test-register.mjs');
const { CATEGORY, personOf } = await import(
  '../deployment/google-proof/scale-domain.mjs'
);
const { queryGenerationKey } = await import(
  '../libs/application-contracts/src/lib/entity-cache.ts'
);

export const ROOT = '/campus-commander-root';
const EVIDENCE = 'deployment/evidence/scale-domain-seed-2026-12-25.json';
const PAGE = 100;
const WARMUPS = 10;
const SAMPLES = 100;
const ROUNDS = 5;
const SYNCS = 3;
/** docs/research/shared-entity-kit-technical-design.md, section 8. */
const P95_LIMIT_MS = 1000;
const SYNC_LIMIT_MS = 30 * 60_000;
const BY_UNIT = { sort: { field: 'orgUnitPath', direction: 'asc' } };

const run = promisify(execFile);
export const docker = async (...args) =>
  (await run('docker', args)).stdout.trim();
const round = (value) => Number(value.toFixed(1));

/** An error with a text of this file, which holds no value of a user. */
export class CheckError extends Error {}

/** What an error may say. The text of another error can hold a real account or the key path. */
export function plainError(error) {
  if (error instanceof CheckError) return error.message;
  const words = [error?.code, error?.name];
  return words.find((word) => /^\w{1,40}$/.test(word ?? '')) ?? 'unknown';
}

/** The body of an answer. A failed answer gives an error with the status and the code alone. */
export function bodyOf({ status, text }) {
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // The status and the missing code say enough.
  }
  if ([200, 201].includes(status) && body !== null) return body;
  const code = /^[\w-]{1,40}$/.test(body?.reason ?? '') ? body.reason : 'none';
  throw new CheckError(`status ${status}, code ${code}`);
}

/** The expected numbers. The seed evidence of the live domain holds them. */
export async function expectedCounts(file = EVIDENCE) {
  const { runs } = JSON.parse(await readFile(file, 'utf8'));
  const { counts, outside } = runs.at(-1);
  return {
    users: counts.users + outside.users,
    testUsers: counts.users,
    otherUsers: outside.users,
    suspended: counts.byState.suspended,
    units: counts.units,
    otherUnits: outside.units,
    byUnit: counts.byUnit,
  };
}

/** The number of a test user, or null for another account. */
const numberOf = ({ primaryEmail }, domain) => {
  const [local, host] = primaryEmail.toLowerCase().split('@');
  const [, number] = /^cc-test-([1-9]\d*)$/.exec(local) ?? [];
  return number && host === domain.toLowerCase() ? Number(number) : null;
};
/** Google gives a number as text, and an entry of a list can hold a type and another place. */
const textOf = (value) =>
  Array.isArray(value)
    ? JSON.stringify(value.map((entry) => String(entry.value)).sort())
    : String(value);

/** The names of the fields in which a row differs from its made-up person. */
export function differingFields(row, person) {
  const held = row.customSchemas?.[CATEGORY] ?? {};
  const wanted = person.customSchemas[CATEGORY];
  const names = Object.keys({ ...wanted, ...held });
  return [
    ['givenName', row.givenName, person.name.givenName],
    ['familyName', row.familyName, person.name.familyName],
    ['unit', row.orgUnitPath, person.orgUnitPath],
    ['suspended', row.suspended, person.suspended],
    ...names.map((name) => [name, textOf(held[name]), textOf(wanted[name])]),
  ]
    .filter(([, actual, expected]) => actual !== expected)
    .map(([name]) => name);
}

/** Compare each test user with its made-up person. Another account counts, and no more. */
export function compareData(rows, { domain, expected }) {
  const numbers = new Set();
  const byUnit = {};
  const differing = {};
  let equal = 0;
  let suspended = 0;
  for (const row of rows) {
    const number = numberOf(row, domain);
    if (number === null) continue;
    numbers.add(number);
    const person = personOf(number, { domain, root: ROOT });
    const fields = differingFields(row, person);
    if (fields.length === 0) equal += 1;
    for (const name of fields) differing[name] = (differing[name] ?? 0) + 1;
    if (row.suspended) suspended += 1;
    const unit = row.orgUnitPath.replace(ROOT, '');
    byUnit[unit] = (byUnit[unit] ?? 0) + 1;
  }
  return {
    testUsers: numbers.size,
    equal,
    suspended,
    units: Object.keys(byUnit).length,
    unitsWithSeedCount: Object.keys(expected.byUnit).filter(
      (unit) => byUnit[unit] === expected.byUnit[unit],
    ).length,
    otherUsers: rows.length - numbers.size,
    differing,
  };
}

/** Count the units as the seed evidence does: the test root counts as outside. */
export function countUnits(units) {
  const paths = units.map((unit) => unit.orgUnitPath);
  const below = paths.filter((path) => path.startsWith(`${ROOT}/`)).length;
  const listsDomainRoot = paths.includes('/');
  return {
    below,
    outside: paths.length - below - (listsDomainRoot ? 1 : 0),
    listsTestRoot: paths.includes(ROOT),
    listsDomainRoot,
  };
}

/** The requests between two counts of the gate, by kind. */
export function requestsBetween(before, after) {
  const minus = (one, other = {}) =>
    Object.fromEntries(
      Object.entries(one).map(([name, value]) => [
        name,
        typeof value === 'object'
          ? minus(value, other[name])
          : value - (other[name] ?? 0),
      ]),
    );
  return Object.fromEntries(
    Object.entries(minus(after, before)).filter(
      ([, count]) => count.sent + count.refused > 0,
    ),
  );
}

/** The memory in MiB of a line of `docker stats`, such as `98.5MiB / 31.2GiB`. */
export function toMiB(usage) {
  const [, value, unit] = /^([\d.]+)(B|KiB|MiB|GiB)\b/.exec(usage) ?? [];
  if (value === undefined) throw new CheckError('docker stats gave no value');
  const exponent = ['B', 'KiB', 'MiB', 'GiB'].indexOf(unit) - 2;
  return round(Number(value) * 1024 ** exponent);
}

/** Read `docker stats` each 2 seconds. Each value belongs to the phase that runs at its start. */
function watchMemory({ api, worker }) {
  const samples = {};
  let phase = 'rest';
  let isOpen = true;
  const loop = (async () => {
    while (isOpen) {
      const [held, startedAt] = [(samples[phase] ??= []), Date.now()];
      const text = await docker(
        ...['stats', '--no-stream', '--format', '{{.MemUsage}}', api, worker],
      );
      held.push(text.split('\n').map(toMiB));
      await delay(Math.max(0, 2000 - (Date.now() - startedAt)));
    }
  })();
  loop.catch(() => undefined);
  const peak = (name, index) =>
    Math.max(...samples[name].map((values) => values[index]));
  return {
    enter: (name) => (phase = name),
    async stop() {
      isOpen = false;
      await loop;
      const of = (index) => ({
        restMiB: samples.rest.at(-1)[index],
        syncPeakMiB: peak('sync', index),
        pageReadsPeakMiB: peak('page reads', index),
      });
      const count = Object.values(samples).flat().length;
      return { api: of(0), worker: of(1), samples: count };
    },
  };
}

/** Each Google name must have the address of the gate alone, inside each app container. */
async function proveNoWayAround({ containers, network, gate }) {
  const script =
    "Promise.all(process.argv.slice(1).map((name) => require('dns').promises.lookup(name, { all: true }))).then((all) => console.log(JSON.stringify(all)))";
  const wanted = JSON.stringify(
    MOCK_GOOGLE_HOSTS.map(() => [{ address: gate.address, family: 4 }]),
  );
  for (const [name, container] of Object.entries(containers)) {
    const found = await docker(
      ...['exec', container, 'node', '-e', script, ...MOCK_GOOGLE_HOSTS],
    );
    if (found !== wanted)
      throw new CheckError(`the ${name} container finds Google past the gate`);
  }
  const all = await docker('ps', '-aq', '--filter', `network=${network}`);
  const format = '{{range .Mounts}}{{.Type}} {{end}}';
  const mounts = await docker('inspect', '-f', format, ...all.split('\n'));
  if (mounts.includes('volume'))
    throw new CheckError('a container of the run holds a volume');
}

async function signIn(page, origin) {
  await page.goto(`${origin}/api/auth/login`);
  await page
    .getByRole('button', { name: 'Sign in as review administrator' })
    .click();
  await page
    .getByRole('heading', { name: 'Your account', exact: true })
    .waitFor();
}

/** Connect through the Google connection page, as a person does. The browser reads the key file. */
async function connect(page, { keyFile, subject, domain }) {
  await page
    .getByRole('link', { name: 'Google connection', exact: true })
    .click();
  await page.getByLabel('Service-account JSON key file').setInputFiles(keyFile);
  await page.getByLabel('Delegated administrator email').fill(subject);
  await page.getByRole('button', { name: 'Check credentials' }).click();
  await page
    .getByText(`(${domain}) as this installation`)
    .waitFor({ timeout: 120_000 });
  await page
    .getByRole('checkbox', {
      name: 'I verified this customer ID and primary domain',
    })
    .check();
  await page.getByRole('button', { name: 'Confirm customer' }).click();
  await page
    .getByRole('heading', { name: 'Customer connected' })
    .waitFor({ timeout: 120_000 });
}

/** Run the full syncs, one after the other. The first one meets an empty database. */
async function runSyncs({ step, api, gate }) {
  const syncs = [];
  let customerId;
  for (let number = 1; number <= SYNCS; number += 1)
    await step(`sync ${number}`, async () => {
      const before = await gate.counts();
      const from = performance.now();
      await api('POST', '/api/users/sync', {});
      let sync;
      do {
        if (performance.now() - from > SYNC_LIMIT_MS)
          throw new CheckError('the sync did not end in time');
        await delay(250);
        ({ sync } = await api('GET', '/api/users/sync'));
      } while (sync.status === 'running');
      const seconds = round((performance.now() - from) / 1000);
      const requests = requestsBetween(before, await gate.counts());
      const { status, failure, userCount } = sync;
      if (status !== 'ready')
        throw new CheckError(`the sync ended as ${status}, code ${failure}`);
      syncs.push({ seconds, status, userCount, requests });
      ({ customerId } = sync);
    });
  return { syncs, customerId };
}

/** The filters of both speed measurements. The rows of the data check give the right counts. */
function filtersOf(rows, domain) {
  const { name, customSchemas } = personOf(1, { domain, root: ROOT });
  const unit = `${ROOT}/CC School 1/Grade 1`;
  const givenName = name.givenName;
  const house = customSchemas[CATEGORY].House;
  const filter = (value, predicate, isMatch) => ({
    ...{ value, predicates: [predicate], count: rows.filter(isMatch).length },
  });
  return {
    unit: filter(
      unit,
      { field: 'orgUnitPath', operator: 'in', values: [unit] },
      (row) => row.orgUnitPath === unit,
    ),
    suspended: filter(
      'Suspended',
      { field: 'status', operator: 'is', values: ['suspended'] },
      (row) => row.suspended && !row.archived,
    ),
    name: filter(
      givenName,
      { field: 'fullName', operator: 'contains', value: givenName },
      (row) => row.fullName?.toLowerCase().includes(givenName.toLowerCase()),
    ),
    house: filter(
      house,
      {
        ...{ field: 'attribute', schemaName: CATEGORY, fieldName: 'House' },
        ...{ operator: 'contains', value: house },
      },
      (row) => row.customSchemas?.[CATEGORY]?.House === house,
    ),
  };
}

/** Time the reads of the API. Each answer must hold the right count. */
async function measureApi({ step, session, total, filters, emptyCache }) {
  const speed = [];
  /** `prepare` runs before each read, outside the time. */
  const time = (operation, cache, { path, body, isRight, prepare }) =>
    step(`${operation}, ${cache}`, async () => {
      // A new session does not end during these samples.
      await session.signIn();
      const taken = [];
      for (let number = 0; number < WARMUPS + SAMPLES; number += 1) {
        await prepare?.();
        const from = performance.now();
        const answer = await session.call(path, { method: 'POST', body });
        const elapsed = performance.now() - from;
        if (!isRight(bodyOf(answer)))
          throw new CheckError('an answer holds another count');
        if (number >= WARMUPS) taken.push(elapsed);
      }
      speed.push({ operation, cache, samples: SAMPLES, ...summarize(taken) });
    });
  const all = { count: total, predicates: [] };
  const byName = { sort: { field: 'fullName', direction: 'desc' } };
  for (const [operation, { count, predicates }, body = {}] of [
    ['first page', all],
    ['sort by name', all, byName],
    ['sort by unit', all, BY_UNIT],
    ['one unit', filters.unit],
    ['suspended', filters.suspended],
    ['name search', filters.name],
    ['one attribute value', filters.house],
    ['offset 1900', all, { offset: 1900 }],
  ]) {
    const wanted = Math.min(PAGE, Math.max(0, count - (body.offset ?? 0)));
    const read = {
      path: '/api/users/query',
      body: { limit: PAGE, predicates, ...body },
      isRight: ({ page }) =>
        page.matching === count && page.rows.length === wanted,
    };
    await time(operation, 'empty cache', { ...read, prepare: emptyCache });
    await time(operation, 'filled cache', read);
  }
  await time('select all', 'no query cache', {
    path: '/api/users/selection/ops',
    body: {
      ...{ gridId: 'users', tabId: randomUUID() },
      ops: [{ op: 'selectAll', predicates: [] }],
    },
    isRight: ({ selection }) => selection.selectedCount === total,
  });
  return speed;
}

/** Wait until the right rows and the right texts of the status bar show. The page gives its time. */
async function waitForRows(page, { ids, offset = 0, texts }) {
  const shown = await page.waitForFunction(
    (wanted) => {
      const rows = [...document.querySelectorAll('[row-id]')];
      const isRight = (row) =>
        wanted.ids[Number(row.getAttribute('row-index')) - wanted.offset] ===
        row.getAttribute('row-id');
      const bar = document.querySelector('.lgr-status-bar')?.textContent ?? '';
      const text = bar.replace(/\s+/g, ' ');
      return (
        rows.length >= Math.min(wanted.ids.length, 10) &&
        rows.every(isRight) &&
        wanted.texts.every((part) => text.includes(part)) &&
        performance.now()
      );
    },
    { ids, offset, texts },
    { polling: 'raf', timeout: 60_000 },
  );
  return shown.jsonValue();
}

/** Time from a click until the right rows and texts show, on the clock of the page. */
async function timeClick(page, target, wanted) {
  await page.evaluate(() => {
    const note = () => (window.scaleClickedAt = performance.now());
    window.addEventListener('click', note, { capture: true, once: true });
  });
  await target.click();
  const shownAt = await waitForRows(page, wanted);
  return shownAt - (await page.evaluate(() => window.scaleClickedAt));
}

/** Time the clicks on the Users page. */
async function measureBrowser({
  step,
  query,
  openPage,
  total,
  filters,
  emptyCache,
}) {
  const taken = {};
  const countOf = (value) => value.toLocaleString('en-US');
  const measure = async () => {
    const page = await openPage();
    const button = (name) => page.getByRole('button', { name, exact: true });
    /** What the page must show for a query. */
    const wantedOf = async (body, texts = []) => {
      const { rows, matching } = await query(body);
      const status = `${countOf(matching)} matching users · ${countOf(total)} in district`;
      const ids = rows.map((row) => row.userId);
      return { ids, offset: body.offset, texts: [status, ...texts] };
    };
    /** Time one click. The query cache is empty, so the click pays for its query. */
    const click = async (action, target, body, texts) => {
      const wanted = await wantedOf(body, texts);
      await emptyCache();
      (taken[action] ??= []).push(await timeClick(page, target, wanted));
    };
    const filter = async (action, field, { predicates }, choose) => {
      await button('Add a filter').click();
      await page.getByRole('combobox', { name: 'Filter field' }).fill(field);
      await page.getByRole('option', { name: field, exact: true }).click();
      await choose(page.getByRole('dialog', { name: field }));
      await click(action, button('Apply'), { ...BY_UNIT, predicates });
      await button('Clear filters').click();
      await waitForRows(page, await wantedOf(BY_UNIT));
    };
    const { unit, suspended, name } = filters;
    const usersLink = page.getByRole('link', { name: 'Users', exact: true });
    await click('open the Users page', usersLink, {});
    const unitHeader = page.locator('.ag-header-cell[col-id="orgUnitPath"]');
    await click('sort by unit', unitHeader, BY_UNIT);
    const byUnit = ['filter by unit', 'Organization unit', unit];
    await filter(...byUnit, async (dialog) => {
      await dialog.getByRole('searchbox').fill(unit.value);
      await dialog.getByRole('checkbox', { name: unit.value }).check();
    });
    await filter('filter by suspended', 'Status', suspended, (dialog) =>
      dialog.getByRole('checkbox', { name: suspended.value }).check(),
    );
    await filter('search by name', 'Name', name, (dialog) =>
      dialog.getByLabel('Value').fill(name.value),
    );
    const last = Math.floor((total - 1) / PAGE) * PAGE;
    const lastPage = { ...BY_UNIT, offset: last };
    await click('go to the last page', button('Last Page'), lastPage);
    const selectAll = page.locator('.lgr-ssrm-selection-footer__select-all');
    const selected = [`Total Selected: ${total}`];
    await click('select all', selectAll, lastPage, selected);
    await page.context().close();
  };
  for (let number = 1; number <= ROUNDS; number += 1)
    await step(`browser round ${number}`, measure);
  return Object.entries(taken).map(([action, times]) => {
    const { medianMs, minMs, maxMs } = summarize(times);
    return { action, samples: times.length, medianMs, minMs, maxMs };
  });
}

/**
 * Start what stands between the app and Google: the gate, and the mock behind it in a rehearsal.
 * `live` holds the key file, the subject, and the domain of a live run. It is null in a rehearsal.
 */
export async function startScaleStack({ live, ...stack }) {
  const expected = await expectedCounts();
  const rehearsal = live
    ? null
    : await (
        await import('./scale-app-check-rehearsal.mjs')
      ).startRehearsal({ ...stack, expected });
  const upstream = rehearsal?.upstream ?? null;
  const gate = await startReadGate({ ...stack, upstream });
  const google = live ?? rehearsal.google;
  return {
    gate,
    check: (app) =>
      checkScaleApp({ ...app, gate, google, expected, rehearsal }),
  };
}

/** Run the check. A live run has no `rehearsal`, so it never calls a write route. */
async function checkScaleApp({
  request,
  ca,
  origin,
  redis,
  network,
  containers,
  gate,
  google,
  expected,
  rehearsal,
}) {
  const startedAt = Date.now();
  const differences = [];
  /** A difference does not end the check, so the record holds each number. */
  const compare = (name, actual, wanted) => {
    if (actual !== wanted)
      differences.push(`${name}: ${actual} instead of ${wanted}`);
  };
  const step = async (name, work) => {
    const from = Date.now();
    try {
      return await work();
    } catch (error) {
      throw new CheckError(`The step "${name}" failed: ${plainError(error)}.`);
    } finally {
      const seconds = round((Date.now() - from) / 1000);
      process.stdout.write(`scale app check: ${name}, ${seconds} s\n`);
    }
  };
  const session = reviewSession({
    ...{ request, ca, publicOrigin: origin, identity: 'administrator' },
  });
  const api = async (method, path, body) =>
    bodyOf(
      await session.callWithSignIn(path, { method, body, timeout: 60_000 }),
    );
  const query = async (body) =>
    (await api('POST', '/api/users/query', { limit: PAGE, ...body })).page;
  const readAll = async (field, limit) => {
    const sort = { field, direction: 'asc' };
    const rows = [];
    for (let offset = 0; ; offset += limit) {
      const page = await query({ sort, offset, limit });
      rows.push(...page.rows);
      if (page.rows.length === 0 || offset + limit >= page.matching)
        return rows;
    }
  };

  let memory;
  const browser = await chromium.launch();
  try {
    const openPage = async () => {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      await signIn(page, origin);
      return page;
    };
    await step('no way around the gate', () =>
      proveNoWayAround({ containers, network, gate }),
    );
    await step('connect', async () => {
      const page = await openPage();
      await connect(page, google);
      await page.context().close();
      await session.signIn();
    });

    memory = watchMemory(containers);
    await step('memory at rest', () => delay(10_000));
    memory.enter('sync');
    const { syncs, customerId } = await runSyncs({ step, api, gate });
    memory.enter('other');
    for (const [index, { userCount }] of syncs.entries())
      compare(`sync ${index + 1} users`, userCount, expected.users);

    const rows = await step('read all rows', () =>
      readAll('primaryEmail', 1000),
    );
    const data = compareData(rows, { domain: google.domain, expected });
    for (const name of ['testUsers', 'suspended', 'units', 'otherUsers'])
      compare(name, data[name], expected[name]);
    compare('equal test users', data.equal, expected.testUsers);
    const { unitsWithSeedCount } = data;
    compare('units with the seed count', unitsWithSeedCount, expected.units);

    const orgUnits = await step('org units', async () => {
      const path = '/api/access/org-units';
      const { state } = await api('POST', `${path}/refresh`, {});
      return { state, ...countUnits((await api('GET', path)).units) };
    });
    compare('org unit refresh', orgUnits.state, 'granted');
    compare('units below the test root', orgUnits.below, expected.units);
    compare('units outside', orgUnits.outside, expected.otherUnits);

    memory.enter('page reads');
    const pages = {};
    for (const field of ['fullName', 'status']) {
      const read = await step(`all pages by ${field}`, () =>
        readAll(field, PAGE),
      );
      const users = new Set(read.map((row) => row.userId)).size;
      pages[field] = { rows: read.length, users };
      compare(`rows by ${field}`, read.length, expected.users);
      compare(`different users by ${field}`, users, expected.users);
    }

    const measured = {
      ...{ step, total: rows.length },
      filters: filtersOf(rows, google.domain),
      // A new generation makes each earlier query of the cache unreachable.
      emptyCache: () => redis.incr(queryGenerationKey('user', customerId)),
    };
    const apiSpeed = await measureApi({ ...measured, session });
    for (const { operation, cache, p95Ms } of apiSpeed)
      if (p95Ms >= P95_LIMIT_MS)
        differences.push(`${operation}, ${cache}: p95 over the limit`);
    const browserSpeed = await measureBrowser({ ...measured, query, openPage });
    const memoryUse = await step('memory', () => memory.stop());

    const app = { api, compare, rows, customerId, gate, containers };
    const refusals =
      rehearsal &&
      (await step('refused writes', () => rehearsal.refuseWrites(app)));
    const counts = await gate.counts();
    const withoutGate =
      rehearsal && (await step('stop the gate', () => rehearsal.stopGate(app)));
    for (const [kind, { sent }] of Object.entries(counts))
      if (sent > 0 && !/^(?:token|tokeninfo|batch|read \w+)$/.test(kind))
        differences.push(`the gate forwarded a request of the kind ${kind}`);

    const record = {
      schemaVersion: 1,
      check: 'scale-app-check',
      google: rehearsal ? 'admin-sdk-mock' : 'live',
      status: differences.length === 0 ? 'passed' : 'failed',
      differences,
      recordedAt: new Date(startedAt).toISOString(),
      sourceRevision: (await run('git', ['rev-parse', 'HEAD'])).stdout.trim(),
      nodeVersion: process.version,
      cpuModel: cpuModelName(os.cpus()[0].model),
      cpuCount: os.cpus().length,
      expected: { ...expected, byUnit: undefined },
      syncs,
      data,
      orgUnits,
      pages,
      memory: memoryUse,
      p95LimitMs: P95_LIMIT_MS,
      apiSpeed,
      browserSpeed,
      refusals,
      withoutGate,
      gate: counts,
      durationSeconds: round((Date.now() - startedAt) / 1000),
    };
    // The guard refuses an address and a link. It also refuses each name of the run.
    for (const name of [customerId, google.domain, google.subject, ROOT])
      cleanRecord(record, name);
    const output =
      process.env.CC_SCALE_EVIDENCE ?? 'dist/scale-app-check/evidence.json';
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    await memory?.stop().catch(() => undefined);
    await browser.close();
  }
}
