import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/**
 * The failure gate of the batch pipeline cleanup suite. `integration.mjs` appends the suite
 * result; a failed check must reject after cleanup so the registered run exits nonzero. Review
 * round 1 (R1) found the suite returned a summary with the failure and the registered run exited
 * zero. The regression runs the exact registered statement with a synthetic PostgreSQL client.
 */

const directory = import.meta.dirname;
const moduleUrl = pathToFileURL(
  resolve(directory, 'batch-pipeline-cleanup.integration.mjs'),
).href;

/** The exact statement of `integration.mjs` that runs the cleanup suite. */
function registeredStatement() {
  const file = resolve(directory, 'integration.mjs');
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const found = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'qualifyBatchPipelineCleanup'
    ) {
      let statement = node;
      while (statement && !ts.isExpressionStatement(statement))
        statement = statement.parent;
      assert.ok(statement, 'the registered call is an expression statement');
      found.push(statement.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.equal(
    found.length,
    1,
    'integration.mjs registers the cleanup suite once',
  );
  assert.match(found[0], /migrator: migrators\[0\]/);
  return found[0];
}

/** Run the registered statement in a child process against a synthetic PostgreSQL client. */
function runRegistered({ remainingFunction }) {
  const script = `
import { writeSync } from 'node:fs';
import { qualifyBatchPipelineCleanup } from ${JSON.stringify(moduleUrl)};

const trace = { connected: [], closed: [], droppedDatabases: [] };
const applied = new Map();
const makeClient = (user, database) => ({
  async query(text, values = []) {
    if (text.includes("current_setting('server_version_num')")) {
      return {
        rows: [{
          version: '180006',
          encoding: 'UTF8',
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
        }],
      };
    }
    if (text.startsWith('SELECT checksum FROM cc.schema_migrations WHERE id = $1')) {
      const checksum = applied.get(values[0]);
      return { rows: checksum ? [{ checksum }] : [] };
    }
    if (text.startsWith('INSERT INTO cc.schema_migrations(id, checksum)')) {
      applied.set(values[0], values[1]);
      return { rows: [] };
    }
    if (text.startsWith('SELECT id FROM cc.schema_migrations ORDER BY id')) {
      return { rows: [...applied.keys()].sort().map((id) => ({ id })) };
    }
    if (text.includes('has_function_privilege')) {
      return { rows: [{ allowed: values.length > 1 }] };
    }
    if (text.startsWith('SELECT to_regprocedure($1) AS signature')) {
      return { rows: [{ signature: values[0] }] };
    }
    if (text.startsWith('SELECT to_regclass($1)::text AS name')) {
      return { rows: [{ name: null }] };
    }
    if (text.startsWith('DROP DATABASE')) trace.droppedDatabases.push(values[0]);
    return { rows: [] };
  },
  async end() {},
});

const runtime = {
  async query(text) {
    if (text.includes('SELECT current_user AS name'))
      return { rows: [{ name: 'cc-app' }] };
    return { rows: [] };
  },
};

const migrator = {
  async query(text, values = []) {
    if (text.includes('FROM pg_proc p JOIN pg_namespace n') && text.includes('proname=ANY'))
      return { rows: ${JSON.stringify(remainingFunction)} };
    if (text.startsWith('SELECT to_regclass($1)::text AS name'))
      return { rows: [{ name: null }] };
    if (text.includes('SELECT p.proname,p.prosrc FROM pg_proc p')) return { rows: [] };
    return { rows: [] };
  },
};

const migrators = [migrator];
const results = [];
const connect = async (user, database) => {
  trace.connected.push(user + '@' + database);
  return makeClient(user, database);
};
const close = async (client) => {
  trace.closed.push(true);
  await client.end();
};

process.on('exit', () => {
  writeSync(1, JSON.stringify({ results, trace }) + '\\n');
});

${registeredStatement()}
`;
  return spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', script],
    {
      encoding: 'utf8',
    },
  );
}

test('the registered invocation exits nonzero when a check asserts a failure and cleans up', () => {
  const result = runRegistered({
    remainingFunction: [
      {
        proname: 'synthetic_function',
        signature: 'cc.synthetic_function()',
      },
    ],
  });
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /check G1: no function or table of the batch pipeline remains and no function body names one: FAIL no dropped function overload remains/,
  );
  assert.match(
    result.stderr,
    /check G2: a fresh database runs every migration and every grant block: pass/,
  );
  assert.match(
    result.stderr,
    /check G3: the runtime executes each kept function and PUBLIC executes none: pass/,
  );
  assert.match(
    result.stderr,
    /Batch pipeline cleanup checks failed: G1: no function or table of the batch pipeline remains and no function body names one/,
  );
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.results, []);
  assert.equal(report.trace.connected.length, 6);
  assert.equal(report.trace.closed.length, 6);
  assert.equal(report.trace.droppedDatabases.length, 2);
});

test('the registered invocation exits zero when every check passes', () => {
  const result = runRegistered({ remainingFunction: [] });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.results.length, 4);
  assert.match(report.results[0], /: pass$/);
  assert.match(report.results[1], /: pass$/);
  assert.match(report.results[2], /: pass$/);
  assert.equal(report.results[3], 'batch pipeline cleanup: pass (3 checks)');
  assert.equal(report.trace.connected.length, 6);
  assert.equal(report.trace.closed.length, 6);
  assert.equal(report.trace.droppedDatabases.length, 2);
});
