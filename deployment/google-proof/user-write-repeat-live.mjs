/**
 * Live check: how often does Google confirm a user change that it does not show?
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-write-repeat-live.mjs <key-file> <subject> <client-id> <test-user>
 *
 * Six series repeat a cycle of writes on the one test user of the argument, one write at a time.
 * The stops, the request guard, the sanitizer, and the restore are those of user-account-live.mjs.
 * The script writes the evidence after each cycle. It prints nothing before the end of the run.
 * A killed process restores nothing, so start the script without a time limit.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  CATEGORY,
  SCOPES,
  UNKNOWN_UNIT,
  halt,
  runCheck,
  runScript,
} from './user-account-live.mjs';
import { isOk, isRefusal, seconds } from './user-clear-live.mjs';

export const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-write-repeat-live.mjs <key-file> <subject> <client-id> <test-user>';

const READ_FIELDS =
  'id,etag,suspended,suspensionReason,orgUnitPath,customSchemas';
/** The fields that a refused update must leave as they are. */
const KEPT_FIELDS = [
  'suspended',
  'suspensionReason',
  'orgUnitPath',
  'customSchemas',
];
const SHOW_SECONDS = 60;
/** One read each second for 60 seconds, then one read each 10 seconds for 5 minutes. */
const SHOW_WATCH = {
  limitMs: 360_000,
  graceMs: 60_000,
  pauseMs: (elapsed) => (elapsed < SHOW_SECONDS * 1000 ? 1000 : 10_000),
};
const REFUSAL_WATCH = { limitMs: 90_000, graceMs: 60_000 };
/** The last write of a cycle is read this long after its state shows. */
const HOLD_MS = 10_000;
const LATE_CASES = 3;
/**
 * No cycle of the series A to E starts later. The longest cycle lasts 28 minutes, series F lasts
 * 8 minutes, and a restore without a failed call lasts 5 minutes. The run stays below 2 hours.
 */
const LAST_START_MS = 75 * 60_000;
/** A missing right, a conflict, and a limit. The run never goes around one. */
const STOP_STATUSES = [403, 412, 429];

const suspend = { write: 'suspend', data: { suspended: true } };
const reactivate = { write: 'reactivate', data: { suspended: false } };
const value = (write, number) => ({
  write,
  data: { customSchemas: { [CATEGORY]: { One: `${write} ${number}` } } },
});

/**
 * The count and the cycle of each series. The next write leaves as soon as a read shows the
 * state. After a write `atOnce` it leaves at the answer, without a read. The user is active before
 * a cycle of series C too, so an old copy can hide a lost Reactivate. `minMs` reads past it.
 */
export const SERIES = {
  A: { count: 40, cycle: () => [suspend, reactivate] },
  B: {
    count: 40,
    cycle: () => [
      suspend,
      { ...suspend, write: 'suspend again', atOnce: true },
      reactivate,
    ],
  },
  C: {
    count: 20,
    minMs: SHOW_SECONDS * 1000,
    cycle: () => [{ ...suspend, atOnce: true }, reactivate],
  },
  D: {
    count: 20,
    cycle: ({ first, other }) => [
      { write: 'move', data: { orgUnitPath: other } },
      { write: 'move back', data: { orgUnitPath: first.orgUnitPath } },
    ],
  },
  E: {
    count: 20,
    cycle: (state, number) => [
      value('value', number),
      value('other value', number),
    ],
  },
  F: {
    count: 5,
    cycle: () => [
      {
        write: 'refused update',
        data: { suspended: true, orgUnitPath: UNKNOWN_UNIT },
        refused: true,
      },
    ],
  },
};

const limitations = [
  'One test user of one domain on one day gives no rate for another user, another domain, or a bulk job.',
  'A read can come from an old copy. A read that shows the old state does not prove that Google lost the change.',
  'Each time starts at the answer of a write and ends at the answer of a read. The check waits one second between two reads for 60 seconds, and then 10 seconds for 5 minutes.',
  'shownAfterSeconds is the first read after which no good read shows the old state again. firstShownAfterSeconds is the first read that shows the new state at all. The two differ when a read goes back to the old state.',
  'The last write of a cycle is read for 10 more seconds after its state shows, and in series C until second 60. Each other write ends at its first read, because the next write leaves at once.',
  'A state counts as not shown in 60 seconds only when a good read at second 60 or later shows the old state. A failed read shows neither state. A write whose reads failed around second 60 counts as unclear.',
  'Each time of a table is an observed time by nearest rank. The table takes it from the confirmed writes whose state shows in 60 seconds.',
  'Series B waits until the first Suspend shows, as the failed run of 2026-12-24 did. The second Suspend of series B and the Suspend of series C have no read, because the next write leaves at the answer.',
  'In series C the state before the cycle equals the last state of the cycle. An old copy then reads as the new state, so a short time of series C proves nothing. The reads until second 60 find a lost Reactivate when the old copy ends before that.',
  'lastReadEtag compares the last read with the answer. An answer and a read hold different fields, and their etags can differ for one state. The etag of a read can return after a change and its reversal, so no etag is a version number.',
  'The cycle with the third late case of a series runs to its end, because the next series starts from the first state of the user.',
  'The check writes only the status, the unit, and one CcLiveAccount value of that user. No body holds a password field. The evidence holds no etag.',
];

/** What the reads after one write show. A failed read shows neither state. */
function describeReads({ bodies, times, proofs, reads, shownAt }, etag) {
  const first = proofs.indexOf(true);
  const old = proofs.lastIndexOf(false);
  const at = (index) => (index === -1 ? null : seconds(times[index]));
  const relation = bodies.at(-1)?.etag === etag ? 'equal' : 'different';
  return {
    firstShownAfterSeconds: at(first),
    shownAfterSeconds: seconds(shownAt),
    oldStateUntilSeconds: at(old),
    goodReads: bodies.length,
    failedReads: reads - bodies.length,
    readsBack:
      first === -1 ? 0 : proofs.slice(first).filter((proof) => !proof).length,
    lastReadEtag: bodies.length ? relation : null,
  };
}

/** Run the series in order. A thrown code ends them, and `runCheck` then restores the user. */
async function runSeries(tools) {
  const { clock, evidence, pause, readBack, save, shows, state } = tools;
  await tools.openUnits();
  await tools.openAccount();
  let lastEtag = state.first.etag;

  const requireAllowed = (at, request, { httpStatus, errorReason = null }) => {
    if (!STOP_STATUSES.includes(httpStatus)) return;
    evidence.stoppedBy = { at, request, httpStatus, errorReason };
    throw halt(`http-${httpStatus}`);
  };
  /** Read the user until `shown` is true for the hold. The last read must be a good one. */
  const watchUser = async (at, shown, limits) => {
    const read = async () => {
      const result = await readBack(READ_FIELDS);
      requireAllowed(at, 'read', result);
      return result;
    };
    const proof = (result) => (isOk(result) ? shown(result) : null);
    return await tools.watch(read, proof, { ...limits, wait: pause });
  };
  /** The record of the last read. A run without a good last read ends. */
  const requireRead = (at, seen) => {
    if (!isOk(seen)) throw halt(`${at}-without-read`);
    state.now = seen.bodies.at(-1);
  };

  /** Send one request and read until its state shows. Return whether the last read shows it. */
  const attempt = async (at, entry, { data, atOnce }, limits) => {
    const result = await tools.write('PATCH', data);
    const etag = result.body?.etag;
    Object.assign(entry, {
      httpStatus: result.httpStatus,
      errorReason: result.errorReason ?? null,
      answerHolds: isOk(result) ? shows(data)(result) : null,
      answerEtagChanged: isOk(result) ? etag !== lastEtag : null,
    });
    requireAllowed(at, 'write', result);
    if (isRefusal(result.httpStatus)) throw halt(`${at}-refused`);
    if (!isOk(result)) throw halt(`${at}-without-answer`);
    lastEtag = etag;
    if (atOnce) return true;
    const seen = await watchUser(at, shows(data), { ...SHOW_WATCH, ...limits });
    Object.assign(entry, describeReads(seen, etag));
    requireRead(at, seen);
    return seen.shownAt !== null;
  };
  /** One change. When no read shows its state for 6 minutes, the same request leaves once more. */
  const change = async (at, entry, item, limits) => {
    if (await attempt(at, entry, item, limits)) return;
    entry.secondRequest = {};
    if (!(await attempt(at, entry.secondRequest, item, limits)))
      throw halt(`${at}-not-shown`);
  };
  /** One update that Google must refuse. Each read is compared with the last read before it. */
  const refuse = async (at, entry, { data }) => {
    const before = state.now;
    const kept = (body) =>
      KEPT_FIELDS.every((name) => isDeepStrictEqual(body[name], before[name]));
    const result = await tools.write('PUT', data);
    entry.httpStatus = result.httpStatus;
    entry.errorReason = result.errorReason ?? null;
    requireAllowed(at, 'write', result);
    if (result.httpStatus !== 400) throw halt(`${at}-not-refused`);
    const seen = await watchUser(at, () => false, REFUSAL_WATCH);
    Object.assign(entry, {
      goodReads: seen.bodies.length,
      failedReads: seen.reads - seen.bodies.length,
      lastReadAfterSeconds: seconds(seen.times.at(-1) ?? null),
      readsWithChange: seen.bodies.filter((body) => !kept(body)).length,
      readsWithOtherEtag: seen.bodies.filter(({ etag }) => etag !== before.etag)
        .length,
    });
    requireRead(at, seen);
    if (!kept(state.now)) throw halt(`${at}-changed`);
  };

  for (const [name, { count, minMs, cycle }] of Object.entries(SERIES)) {
    const series = evidence.series[name];
    const lateCases = () =>
      series.cycles.flatMap(({ writes }) => writes).filter(isLate).length;
    if (name === 'D' && state.other === null) series.endedBy = 'one unit';
    while (series.endedBy === null) {
      if (name !== 'F' && clock() - tools.startedAt >= LAST_START_MS) {
        series.endedBy = 'time limit';
        break;
      }
      await tools.renewClients();
      const number = series.cycles.length + 1;
      const writes = [];
      series.cycles.push({ cycle: number, writes });
      const items = cycle(state, number);
      for (const item of items) {
        const entry = { write: item.write };
        writes.push(entry);
        const at = `${name}-${number}-${item.write}`;
        const limits = item === items.at(-1) ? { holdMs: HOLD_MS, minMs } : {};
        await (item.refused ? refuse : change)(at, entry, item, limits);
      }
      if (lateCases() >= LATE_CASES) series.endedBy = 'three late cases';
      else if (number === count) series.endedBy = 'count';
      await save();
    }
  }
}

/** A good read at second 60 or later shows the old state. */
const isLate = (entry) => entry.oldStateUntilSeconds >= SHOW_SECONDS;

/** One table row, from the confirmed writes that have a good read. */
function rowOf(writes) {
  const read = writes.filter((entry) => entry.answerHolds && entry.goodReads);
  const late = read.filter(isLate);
  const isShown = ({ shownAfterSeconds }) => shownAfterSeconds !== null;
  const times = read
    .filter((entry) => !isLate(entry) && isShown(entry))
    .map((entry) => entry.shownAfterSeconds)
    .filter((time) => time <= SHOW_SECONDS)
    .sort((left, right) => left - right);
  const rank = (share) => times[Math.ceil(share * times.length) - 1] ?? null;
  return {
    count: read.length,
    notShownIn60Seconds: late.length,
    shownLaterWithoutNewRequest: late.filter(isShown).length,
    unclear: read.length - late.length - times.length,
    medianSeconds: rank(0.5),
    p95Seconds: rank(0.95),
    longestSeconds: rank(1),
  };
}

/** The row of the refused updates. */
function refusalRowOf(writes) {
  const read = writes.filter((entry) => entry.goodReads);
  const sum = (name) => read.reduce((total, entry) => total + entry[name], 0);
  return {
    count: read.length,
    readsWithChange: sum('readsWithChange'),
    readsWithOtherEtag: sum('readsWithOtherEtag'),
    goodReads: sum('goodReads'),
    failedReads: sum('failedReads'),
    shortestReadSeconds: read.length
      ? Math.min(...read.map((entry) => entry.lastReadAfterSeconds))
      : null,
  };
}

/** The table of each series, from its cycle records only: one row for each kind of write. */
export function tablesOf(series) {
  const tables = {};
  for (const [name, { cycles }] of Object.entries(series)) {
    const writes = cycles.flatMap((cycle) => cycle.writes);
    const kinds = [...new Set(writes.map((entry) => entry.write))];
    const ofKind = (kind) => writes.filter((entry) => entry.write === kind);
    tables[name] =
      name === 'F'
        ? refusalRowOf(writes)
        : Object.fromEntries([
            ['all', rowOf(writes)],
            ...kinds.map((kind) => [kind, rowOf(ofKind(kind))]),
          ]);
  }
  return tables;
}

export const repeatCheck = {
  name: 'user-write-repeat',
  usage,
  scopes: {
    units: SCOPES.units,
    schemas: SCOPES.schemas,
    user: SCOPES.user,
  },
  limitations,
  sections: () => ({
    tables: {},
    orgUnits: null,
    stoppedBy: null,
    series: Object.fromEntries(
      Object.entries(SERIES).map(([name, { count }]) => [
        name,
        { planned: count, endedBy: null, cycles: [] },
      ]),
    ),
  }),
  steps: runSeries,
  summarize: ({ series }) => ({ tables: tablesOf(series) }),
};

/** Run the six series, restore the user, and write the sanitized evidence. */
export const runRepeat = (credential, options) =>
  runCheck(credential, options, repeatCheck);

await runScript(import.meta.url, repeatCheck);
