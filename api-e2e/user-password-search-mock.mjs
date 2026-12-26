import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { text as textOf } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import {
  PATCH,
  outcome,
  patchCounter,
  qualifyUserPasswordResetsOnMock,
  resetBody,
} from './user-password-reset-mock.mjs';

const RESETS = '/api/users/password-resets';
/** The searched places of the stack. The first one is source 1. */
const SOURCES = [
  ...['application database', 'Kestra database', 'Redis keys'],
  ...['Redis commands', 'job folder', 'Kestra storage'],
  ...['temporary files of the API', 'temporary files of the worker'],
  ...['temporary files of Kestra', 'API log', 'worker log', 'Kestra log'],
  ...['frontend log', 'PostgreSQL log', 'Redis log', 'edge', 'answers'],
];
const PLAIN = 'plain, JSON, or URL';
const HEX = 'hex';
/** Each source has its own marker, but 3 and 4 share one. The sources 16 and 17 have two ways in. */
const MARKERS = [
  { sources: [1], forms: [PLAIN, HEX] },
  { sources: [2], forms: [PLAIN, HEX] },
  { sources: [3, 4] },
  ...[5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((source) => ({
    sources: [source],
  })),
  { sources: [16], part: 'standard output' },
  { sources: [16], part: 'standard error' },
  { sources: [17], part: 'body' },
  { sources: [17], part: 'header' },
];
/** The marker of a file source, of the two Redis sources, and of the two databases. */
const MARKER_FILE = 'cc-password-search';
const MARKER_KEY = 'cc:password-search';
const MARKER_TABLE = 'public.password_search';
/** The Docker log driver divides a longer line at this byte. */
const LOG_LINE_BYTES = 16_384;
/** The last line of each dump that pg_dump wrote to its end. */
const DUMP_END = 'PostgreSQL database dump complete';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const pick = (characters) => characters[randomInt(characters.length)];

/**
 * A password or a marker: a code, the signs that a form can change, and the same code again. The code
 * has 8 random letters and digits and starts with a letter. A cut value still holds one of the two.
 */
function makeSecret(name) {
  let code = pick(LETTERS);
  while (code.length < 8) code += pick(`${LETTERS}0123456789`);
  return { name, code, value: `${code}"\\%+ /${code}` };
}

/** The base64 characters that the code alone decides when it stands behind `before` other bytes. */
const base64Of = (code, before) =>
  Buffer.from('\0'.repeat(before) + code)
    .toString('base64')
    .slice(
      Math.ceil((8 * before) / 6),
      Math.floor((8 * (before + code.length)) / 6),
    );

/**
 * The text that a code leaves in each form. JSON, a URL, and a dump keep letters and digits, so the
 * code itself finds these forms. Base64 writes 3 bytes as 4 characters, so the code has one text for
 * each position in a group. Letters and digits never give `+` or `/` there, so base64url is equal.
 */
const textsOf = (code) => [
  [PLAIN, code],
  ['base64 behind 0 bytes', base64Of(code, 0)],
  ['base64 behind 1 bytes', base64Of(code, 1)],
  ['base64 behind 2 bytes', base64Of(code, 2)],
  [HEX, Buffer.from(code).toString('hex')],
];

const needlesOf = (kind, secrets) =>
  secrets.flatMap(({ name, code }) =>
    textsOf(code).map(([form, text]) => ({ kind, name, form, text })),
  );

/**
 * Prepare a search of byte streams for all needles. Each call of the answer begins one stream. `write`
 * keeps the end of each chunk for the next one, so it finds a text that two chunks divide. A text
 * holds letters, digits, spaces, and hyphens alone, so the pattern takes it as it is.
 */
function searchFor(needles) {
  const byText = Map.groupBy(needles, (needle) => needle.text);
  const pattern = new RegExp([...byText.keys()].join('|'), 'g');
  const kept = Math.max(...needles.map(({ text }) => text.length)) - 1;
  return () => {
    const found = new Set();
    let end = '';
    const write = (chunk) => {
      // Latin-1 gives one character for each byte.
      const text = end + Buffer.from(chunk).toString('latin1');
      for (const [match] of text.matchAll(pattern))
        for (const needle of byText.get(match)) found.add(needle);
      end = text.slice(-kept);
    };
    return { found, write };
  };
}

/** Check the search with a marker in each form, in each base64 position, and across two chunks. */
export function checkSearch() {
  const { code, value } = makeSecret('the check of the search');
  const begin = searchFor(needlesOf('marker', [{ name: 'check', code }]));
  const finds = (form, ...chunks) => {
    const search = begin();
    for (const chunk of chunks) search.write(chunk);
    return [...search.found].some((needle) => needle.form === form);
  };
  // Each text holds the code once, so a cut inside the code needs the kept end of the first chunk.
  const texts = [
    [PLAIN, code],
    [HEX, Buffer.from(code).toString('hex')],
  ];
  for (const encoding of ['base64', 'base64url'])
    for (const before of [0, 1, 2]) {
      // `base64Of` counts with neighbors of zero bits. These neighbors have each bit set, so a
      // character that a neighbor decides fails here.
      const neighbors = [before, 2].map((size) => Buffer.alloc(size, 0xff));
      const bytes = Buffer.concat([
        neighbors[0],
        Buffer.from(code),
        neighbors[1],
      ]);
      texts.push([`base64 behind ${before} bytes`, bytes.toString(encoding)]);
    }
  for (const [form, text] of texts)
    for (let cut = 0; cut < text.length; cut += 1)
      assert.ok(
        finds(form, text.slice(0, cut), text.slice(cut)),
        `The search misses the form ${form} when a chunk ends at byte ${cut}.`,
      );
  for (const text of [value, JSON.stringify(value), encodeURIComponent(value)])
    assert.ok(finds(PLAIN, text), `The search misses the form ${PLAIN}.`);
  assert.ok(!finds(PLAIN, makeSecret('another').value), 'A false hit.');
}

/** The entries of a tar stream of `docker cp`: the path, the header with each name, and the bytes. */
async function* entriesOf(stream) {
  const chunks = stream[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  const more = async () => {
    const { value, done } = await chunks.next();
    if (done) throw new Error('The archive ends before its end mark.');
    rest = Buffer.concat([rest, value]);
  };
  const take = async (size) => {
    while (rest.length < size) await more();
    const part = rest.subarray(0, size);
    rest = rest.subarray(size);
    return part;
  };
  async function* bytesOf(size) {
    for (let left = size; left > 0; ) {
      if (rest.length === 0) await more();
      const part = await take(Math.min(left, rest.length));
      left -= part.length;
      yield part;
    }
  }
  // A path above 100 bytes stands in a record before its entry, in one of two formats. The names hold
  // each record and each header, so they also hold the target of a link.
  let [names, longPath] = ['', ''];
  for (;;) {
    const header = await take(512);
    if (header.every((byte) => byte === 0)) break;
    const text = (from, to) => header.toString('utf8', from, to).split('\0')[0];
    const size = Number.parseInt(text(124, 136), 8);
    assert.ok(size >= 0, 'An archive entry has no size.');
    const type = text(156, 157);
    names += header.toString('latin1');
    if (type === 'L' || type === 'x') {
      const record = (await take(size)).toString('utf8');
      names += record;
      longPath =
        type === 'L'
          ? record.split('\0')[0]
          : (/^\d+ path=(.*)$/m.exec(record)?.[1] ?? '');
    } else {
      const folder = text(257, 263) === 'ustar' ? text(345, 500) : '';
      const path = longPath || join(folder, text(0, 100));
      const content = bytesOf(size);
      yield { path, names, content };
      // The caller can leave the bytes of an entry unread.
      while (!(await content.next()).done);
      [names, longPath] = ['', ''];
    }
    await take((512 - (size % 512)) % 512);
  }
  while (!(await chunks.next()).done);
}

/**
 * Run one Docker command. `input` goes to its standard input, so no argument holds a secret. `read`
 * takes each of its two output streams. A command that ends with an error throws.
 */
async function runDocker(args, read, input = '') {
  const child = spawn('docker', args, { stdio: 'pipe' });
  const closed = once(child, 'close');
  closed.catch(() => undefined);
  child.stdin.on('error', () => undefined);
  child.stdin.end(input);
  try {
    await Promise.all([read(child.stdout, 'out'), read(child.stderr, 'err')]);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  const [code, signal] = await closed;
  if (code !== 0)
    throw new Error(
      `docker ${args.join(' ')} ended with ${signal ?? `code ${code}`}.`,
    );
}

/** Hold back what this process writes. The edge runs in it, so this is the log of the edge. */
function holdOutput() {
  const held = [];
  const streams = [process.stdout, process.stderr];
  const writes = streams.map((stream) => stream.write);
  for (const stream of streams)
    stream.write = (chunk, encoding, done) => {
      const callback = typeof encoding === 'function' ? encoding : done;
      const charset = typeof encoding === 'string' ? encoding : 'utf8';
      held.push({ stream, bytes: Buffer.from(chunk, charset) });
      if (callback) process.nextTick(callback);
      return true;
    };
  const end = () => {
    for (const [index, stream] of streams.entries())
      stream.write = writes[index];
  };
  return { held, streams, end };
}

/**
 * The password search of the Users S4 design, section 14. It runs the reset cases, each one with its
 * own password. Then it searches 17 places of the stack for each password. A marker in each place
 * proves that the search reads this place. No output holds a password, a code, or a marker.
 *
 * Out of its reach: the memory of a process, and the write-ahead log and the free space of PostgreSQL.
 */
export async function qualifyPasswordSearchOnMock({
  mock,
  migrator,
  customer,
  call,
  headers,
  session,
  control,
  restartApi,
  groupRoleUserIds,
  redis,
  runDirectory,
  containers,
  apiLog,
  readRedis,
}) {
  const startedAt = performance.now();
  checkSearch();
  const passwords = [];
  const markers = MARKERS.map(({ sources, part, forms = [PLAIN] }) => {
    const name = `marker of source ${[sources.join(' and '), part].filter(Boolean).join(', ')}`;
    return { ...makeSecret(name), sources, part, forms };
  });
  /** The request ID of each reset that began. */
  const began = new Set();
  const hits = new Set();
  const seen = new Set();
  const problems = new Set();

  let prepared = null;
  /** Begin the search of one stream for all passwords, markers, and rows that the run knows. */
  const begin = () => {
    prepared ??= searchFor([
      ...needlesOf('password', passwords),
      ...needlesOf('marker', markers),
      ...[...began, DUMP_END].map((text) => ({
        ...{ kind: 'row', name: text, form: PLAIN, text },
      })),
    ]);
    return prepared();
  };
  const makePassword = (name) => {
    const password = makeSecret(name);
    passwords.push(password);
    prepared = null;
    return password.value;
  };
  const isSecret = ({ kind }) => kind !== 'row';
  const holdsSecret = (text) => {
    const search = begin();
    search.write(text);
    return [...search.found].some(isSecret);
  };
  const title = (source) => `source ${source}, ${SOURCES[source - 1]}`;
  const key = (...parts) => JSON.stringify(parts);
  /** Note what a search found. A path ends before the first name that holds a secret. */
  const note = (source, { found }, path = '') => {
    for (const { kind, name, form } of found) {
      if (kind !== 'password') {
        seen.add(key(source, name, form));
        continue;
      }
      const names = path.split(sep);
      const secret = names.findIndex(holdsSecret);
      if (secret >= 0) names.splice(secret, Infinity, '(a name with a hit)');
      const file = path && `, file ${names.join(sep)}`;
      hits.add(`${title(source)}: case "${name}", form ${form}${file}`);
    }
  };
  /** Search a text, or a stream of bytes, as a part of a source. */
  const read = async (source, input, path) => {
    const search = begin();
    if (typeof input === 'string') search.write(input);
    else for await (const chunk of input) search.write(chunk);
    note(source, search, path);
  };
  /** The text of an error for an output. An error that holds a secret gives a fixed text. */
  const safeText = (error, text) => {
    const all = { depth: null, maxStringLength: null, maxArrayLength: null };
    return holdsSecret(inspect(error, all))
      ? 'the text of this error holds a secret'
      : text;
  };
  /** Run one step of a source. A step that fails is a problem of the pass, and the next step runs. */
  const step = async (source, run) => {
    try {
      await run();
    } catch (error) {
      problems.add(`${title(source)}: ${safeText(error, error.message)}`);
    }
  };

  /** Search an answer. In place of an answer with a secret, the caller gets a fixed text. */
  const searchAnswer = (answer) => {
    const parts = [JSON.stringify(answer.headers), answer.text];
    const secret = parts.map((part) => {
      const search = begin();
      search.write(part);
      note(17, search);
      return [...search.found].some(isSecret);
    });
    if (!secret.includes(true)) return answer;
    return { ...answer, headers: {}, text: '"This answer holds a secret."' };
  };
  const searchedCall = async (path, options = {}) => {
    const reset = options.method === 'POST' && path === RESETS;
    const start = () => {
      if (!reset || !options.body) return;
      began.add(options.body.requestId);
      prepared = null;
    };
    let answer;
    try {
      answer = await call(path, options);
    } catch (error) {
      // A case loses its answer only after the send, so this reset began.
      start();
      throw error;
    }
    if (answer.status === 200) start();
    return searchAnswer(answer);
  };
  const searchTemporaryFiles = (source, container) =>
    step(source, () =>
      runDocker(['cp', `${container}:/tmp`, '-'], async (stream, name) => {
        if (name === 'err') return await read(source, stream);
        for await (const { path, names, content } of entriesOf(stream)) {
          // The container mounts the run directory below `/tmp`. The sources 5 and 6 search it.
          if (`/${path}`.startsWith(`${runDirectory}/`)) continue;
          await read(source, names, path);
          await read(source, content, path);
        }
      }),
    );
  let searchMs = 0;
  /** The kill takes the `/tmp` folder of the API container away, so the search reads it first. */
  const searchedRestart = async (options) => {
    const searchedAt = performance.now();
    await searchTemporaryFiles(7, containers().api);
    await step(10, () => read(10, apiLog()));
    searchMs += performance.now() - searchedAt;
    await restartApi(options);
  };

  /** The cases that `user-password-reset-mock.mjs` does not run. */
  const runOwnCases = async () => {
    const { counted, patched } = patchCounter({ mock, control });
    const { rows } = await migrator.query(
      `SELECT user_id FROM cc.users
        WHERE customer_id=$1 AND removed_at IS NULL AND NOT suspended
          AND NOT is_admin AND NOT is_delegated_admin AND user_id<>ALL($2)
        ORDER BY user_id DESC OFFSET 2 LIMIT 2`,
      [customer, groupRoleUserIds],
    );
    assert.equal(rows.length, 2, 'The mock stack holds two more plain users.');
    const [first, second] = rows.map((row) => row.user_id);
    const send = async (options) => {
      await session();
      const post = { method: 'POST', headers: headers(), timeout: 40_000 };
      return await searchedCall(RESETS, { ...post, ...options });
    };

    const refusal = {
      ...{ kind: 'status', method: PATCH, status: 400 },
      ...{ reason: 'invalid', count: 1 },
    };
    const refused = resetBody(first, makePassword('refused by Google'));
    const [answer, sent] = await counted([refusal], () =>
      send({ body: refused }),
    );
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(
      [JSON.parse(answer.text), sent],
      [outcome('failed', 'request-failed'), 1],
    );

    const nobody = '999999999999999999999';
    const unknown = await send({
      body: resetBody(nobody, makePassword('unknown user')),
    });
    assert.equal(unknown.status, 404, unknown.text);
    assert.deepEqual(JSON.parse(unknown.text), { reason: 'user-not-found' });

    const bare = makePassword('not JSON, the bare password');
    const unquoted = makePassword('not JSON, a password without quotes');
    const extra = makePassword('JSON with an extra key');
    for (const options of [
      { raw: bare },
      {
        raw: `{"requestId":"${randomUUID()}","userId":"${first}","password":${unquoted},"changeAtNextSignIn":true}`,
      },
      { body: { ...resetBody(first, extra), copy: extra } },
    ]) {
      const invalid = await send(options);
      assert.equal(invalid.status, 400, invalid.text);
      assert.equal(JSON.parse(invalid.text).code, 'invalid-request');
    }

    // The API ends a reset also when nobody waits for its answer.
    const body = resetBody(second, makePassword('the client leaves'));
    const hang = { kind: 'hang', method: PATCH, ms: 3_000, count: 1 };
    const left = await counted([hang], async () => {
      let client;
      const onRequest = (request) => {
        client = request;
      };
      const sending = send({ body, onRequest }).then(
        () => 'an answer',
        () => 'no answer',
      );
      await patched();
      client.destroy();
      assert.equal(await sending, 'no answer');
      const end = Date.now() + 30_000;
      for (;;) {
        await session();
        const stored = await searchedCall(`${RESETS}/${body.requestId}`);
        assert.equal(stored.status, 200, stored.text);
        const reset = JSON.parse(stored.text);
        if (reset.outcome !== 'running') return reset;
        assert.ok(Date.now() < end, 'The reset did not end in 30 seconds.');
        await delay(500);
      }
    });
    assert.deepEqual(left, [outcome('done'), 1]);
  };

  const markerOf = (source, part) =>
    markers.find(
      (marker) => marker.sources.includes(source) && marker.part === part,
    );
  const databases = [
    [1, 'cc-app'],
    [2, 'cc-kestra'],
  ];
  const folders = [
    [5, 'artifacts'],
    [6, 'kestra-storage'],
  ];
  const runSql = (database, sql) =>
    runDocker(
      [
        ...['exec', '-i', containers().database, 'psql', '-X', '-q'],
        ...['-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database],
      ],
      textOf,
      sql,
    );

  /** Put each marker into its source, on the way that a leak takes. */
  const plant = async (monitor, commands) => {
    const { api, worker, kestra, frontend } = containers();
    const pipe = (source, container, path, text) =>
      step(source, () =>
        runDocker(
          ['exec', '-i', container, 'sh', '-c', `cat > ${path}`],
          textOf,
          text,
        ),
      );
    for (const [source, database] of databases) {
      const text = `$marker$${markerOf(source).value}$marker$`;
      await step(source, () =>
        runSql(
          database,
          `CREATE TABLE ${MARKER_TABLE} (a text, b jsonb, c bytea);
           INSERT INTO ${MARKER_TABLE} VALUES
             (${text}, to_jsonb(${text}::text), convert_to(${text}, 'UTF8'));`,
        ),
      );
    }
    await step(4, async () => {
      const { code, value } = markerOf(4);
      await redis.set(MARKER_KEY, value);
      const end = Date.now() + 5_000;
      while (!commands.some((command) => command.includes(code))) {
        assert.ok(Date.now() < end, 'MONITOR did not show the marker.');
        await delay(50);
      }
    });
    // MONITOR also shows the command of the next marker, and this one belongs to source 15.
    if (monitor.isOpen) monitor.destroy();
    await step(15, () =>
      redis.eval('return redis.log(redis.LOG_WARNING, ARGV[1])', {
        ...{ keys: [], arguments: [markerOf(15).value] },
      }),
    );
    await step(14, () =>
      runSql(
        'cc-app',
        `DO $do$ BEGIN RAISE LOG '%', $marker$${markerOf(14).value}$marker$; END $do$;`,
      ),
    );
    for (const [source, folder] of folders)
      await step(source, () =>
        writeFile(
          join(runDirectory, folder, MARKER_FILE),
          markerOf(source).value,
        ),
      );
    for (const [source, container] of [
      [7, api],
      [8, worker],
      [9, kestra],
    ])
      await pipe(
        ...[source, container, `/tmp/${MARKER_FILE}`],
        markerOf(source).value,
      );
    // The log driver divides the worker marker, and `docker logs` joins it. This line holds the code
    // once. A second copy would stand whole on one side of the cut.
    const filler = 'x'.repeat(LOG_LINE_BYTES - 4);
    for (const [source, container, line] of [
      [10, api, markerOf(10).value],
      [11, worker, `${filler}${markerOf(11).code}`],
      [12, kestra, markerOf(12).value],
      [13, frontend, markerOf(13).value],
    ])
      await pipe(source, container, '/proc/1/fd/1', `${line}\n`);
    process.stdout.write(`${markerOf(16, 'standard output').value}\n`);
    process.stderr.write(`${markerOf(16, 'standard error').value}\n`);
    searchAnswer({ headers: {}, text: markerOf(17, 'body').value });
    const header = { 'x-marker': markerOf(17, 'header').value };
    searchAnswer({ headers: header, text: '' });
  };

  /** The markers of a source that no search of this source found. */
  const missingOf = (source) =>
    markers
      .filter((marker) => marker.sources.includes(source))
      .flatMap(({ name, part, forms }) =>
        forms
          .filter((form) => !seen.has(key(source, name, form)))
          .map((form) => part ?? form),
      );
  /** Read a log until it shows its marker. The log driver writes a line after a short time. */
  const searchLog = (source, readLog) =>
    step(source, async () => {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        await readLog();
        if (missingOf(source).length === 0) return;
        await delay(500);
      }
    });
  const searchKeys = async (connect) => {
    const client = connect();
    client.on('error', () => undefined);
    await client.connect();
    const readers = {
      string: (name) => client.get(name),
      list: (name) => client.lRange(name, 0, -1),
      set: (name) => client.sMembers(name),
      zset: (name) => client.zRangeWithScores(name, 0, -1),
      hash: (name) => client.hGetAll(name),
      stream: (name) => client.xRange(name, '-', '+'),
    };
    const readKey = async (name) => {
      const type = await client.type(name);
      // The key expired after the scan. MONITOR showed the command that wrote it.
      if (type === 'none') return;
      assert.ok(readers[type], `No reader for the key type ${type}.`);
      const value = JSON.stringify(await readers[type](name));
      await read(3, `${name}\n${value}`);
    };
    try {
      for await (const names of client.scanIterator({ COUNT: 500 }))
        await Promise.all(names.map(readKey));
    } finally {
      client.destroy();
    }
  };
  const searchFolder = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      const path = relative(runDirectory, file);
      const source = path.split(sep)[0] === 'kestra-storage' ? 6 : 5;
      await read(source, path, path);
      await step(source, async () => {
        try {
          if (entry.isDirectory()) await searchFolder(file);
          if (entry.isFile()) await read(source, createReadStream(file), path);
        } catch (error) {
          // A file that went away after the listing stands in no folder.
          if (error.code !== 'ENOENT') throw error;
        }
      });
    }
  };
  /** Search the held output. The answer is true after a hit. */
  const searchHeld = ({ held, streams }) =>
    streams
      .map((stream) => {
        const search = begin();
        for (const entry of held)
          if (entry.stream === stream) search.write(entry.bytes);
        note(16, search);
        return [...search.found].some(({ kind }) => kind === 'password');
      })
      .includes(true);

  /** Search the 17 sources once. The cases already filled source 17. */
  const searchSources = async (connect, commands, output) => {
    const names = containers();
    for (const [source, database] of databases) {
      const dump = ['pg_dump', '-U', 'postgres', '--data-only', database];
      await step(source, async () => {
        await runDocker(['exec', names.database, ...dump], (stream) =>
          read(source, stream),
        );
        const complete = seen.has(key(source, DUMP_END, PLAIN));
        assert.ok(complete, 'The dump has no last line.');
      });
    }
    await step(1, () => {
      const lost = [...began].filter((id) => !seen.has(key(1, id, PLAIN)));
      const text = `The dump lacks ${lost.length} of ${began.size} request IDs.`;
      assert.equal(lost.length, 0, text);
    });
    await step(3, () => searchKeys(connect));
    await step(4, () => read(4, commands.join('\n')));
    await step(5, () => searchFolder(runDirectory));
    await searchTemporaryFiles(7, names.api);
    await searchTemporaryFiles(8, names.worker);
    await searchTemporaryFiles(9, names.kestra);
    await searchLog(10, () => read(10, apiLog()));
    for (const [source, container] of [
      [11, names.worker],
      [12, names.kestra],
      [13, names.frontend],
      [14, names.database],
      [15, names.redis],
    ])
      await searchLog(source, () =>
        runDocker(['logs', container], (stream) => read(source, stream)),
      );
    searchHeld(output);
  };

  const clean = async () => {
    for (const [source, database] of databases)
      await step(source, () =>
        runSql(database, `DROP TABLE IF EXISTS ${MARKER_TABLE};`),
      );
    await step(3, () => redis.del(MARKER_KEY));
    for (const [source, folder] of folders)
      await step(source, () =>
        rm(join(runDirectory, folder, MARKER_FILE), { force: true }),
      );
  };
  /** Print the held output once. After a hit it stays back. A line with a marker always stays back. */
  const release = (output) => {
    output.end();
    if (searchHeld(output)) return;
    for (const { stream, bytes } of output.held.splice(0))
      if (!holdsSecret(bytes)) stream.write(bytes);
  };

  return await readRedis(async (connect) => {
    const monitor = connect();
    monitor.on('error', () => undefined);
    await monitor.connect();
    const commands = [];
    await monitor.monitor((command) => commands.push(command));
    const output = holdOutput();
    // An uncaught error ends the test process during the cases, and `output` holds its report.
    process.once('exit', () => release(output));
    const results = [];
    const failures = [];
    let resetMs = 0;
    try {
      const resetsAt = performance.now();
      results.push(
        ...(await qualifyUserPasswordResetsOnMock({
          ...{ mock, migrator, customer, headers, session, control },
          ...{ call: searchedCall, restartApi: searchedRestart },
          ...{ groupRoleUserIds, makePassword },
        })),
      );
      resetMs = performance.now() - resetsAt - searchMs;
      await runOwnCases();
    } catch (error) {
      failures.push(safeText(error, error.stack));
    }
    try {
      await plant(monitor, commands);
      if (monitor.isOpen) monitor.destroy();
      await searchSources(connect, commands, output);
    } finally {
      if (monitor.isOpen) monitor.destroy();
      await clean();
      release(output);
    }
    const missing = SOURCES.map((_, index) => index + 1)
      .filter((source) => missingOf(source).length > 0)
      .map(
        (source) =>
          `${title(source)}: no marker (${missingOf(source).join('; ')})`,
      );
    const report = [
      ['each case ends as expected', failures],
      ['no source holds a password', [...hits]],
      ['each source shows its marker', missing],
      ['each source is complete', [...problems]],
    ]
      .filter(([, lines]) => lines.length > 0)
      .map(([check, lines]) => [`${check}:`, ...lines].join('\n  '));
    if (report.length > 0)
      throw new Error(`The password search failed.\n${report.join('\n')}`);
    const added = Math.round((performance.now() - startedAt - resetMs) / 1_000);
    return [
      ...results,
      `${passwords.length} passwords, also with a refusal of Google, an unknown user, three faulty bodies, and a client that leaves, end as expected: pass`,
      `no password stands in the 17 sources, and each source shows its marker (the search adds ${added} seconds): pass`,
    ];
  });
}
