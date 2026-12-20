import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * The security event writers of audit card 3. `DatabaseService.audit` and the diagnostic
 * PostgreSQL fixture call the definer function `cc.record_security_event`, never a direct
 * INSERT into `cc.security_events`. The fixture keeps its read-back and its rollback check.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { DatabaseService } = await import('./database/database.service.ts');
const { DiagnosticsService } = await import(
  './diagnostics/diagnostics.service.ts'
);

const principalId = '11111111-1111-4111-8111-111111111111';
const correlationId = '22222222-2222-4222-8222-222222222222';
const writerSql = 'SELECT cc.record_security_event($1,$2,$3,$4,$5)';

function fixtureClient(options = {}) {
  const statements = [];
  let marker;
  return {
    statements,
    released: false,
    async query(text, values = []) {
      statements.push({ text, values });
      if (text === writerSql) {
        marker = values[0];
        return { rows: [], rowCount: 1 };
      }
      if (text === 'SELECT id FROM cc.security_events WHERE id=$1') {
        const rolledBack = statements.some(
          (entry) => entry.text === 'ROLLBACK',
        );
        if (!rolledBack) {
          if (options.readBackEmpty) return { rows: [], rowCount: 0 };
          return { rows: [{ id: marker }], rowCount: 1 };
        }
        if (options.rollbackLeaked)
          return { rows: [{ id: marker }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: null };
    },
    release() {
      this.released = true;
    },
  };
}

function diagnosticsWith(client) {
  const audited = [];
  const released = [];
  const database = {
    audited,
    async audit(event, correlation, actor, detail) {
      audited.push({ event, correlation, actor, detail });
    },
    connection: { connect: async () => client },
  };
  const cache = {
    async reserve() {
      return true;
    },
    async release(...args) {
      released.push(args);
    },
  };
  return {
    service: new DiagnosticsService(database, cache, {}, {}),
    audited,
    released,
  };
}

test('audit calls cc.record_security_event with the event, actor, correlation, and detail', async () => {
  const statements = [];
  const pool = {
    async query(text, values) {
      statements.push({ text, values });
      return { rows: [], rowCount: 1 };
    },
  };
  const service = new DatabaseService({ deployment: undefined });
  service.pool = pool;
  await service.audit(
    'access-denied',
    correlationId,
    principalId,
    'devices:read',
  );
  assert.equal(statements.length, 1);
  assert.equal(statements[0].text, writerSql);
  const [id, actor, event, correlation, detail] = statements[0].values;
  assert.match(
    id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(
    [actor, event, correlation, detail],
    [principalId, 'access-denied', correlationId, 'devices:read'],
  );
  assert.doesNotMatch(statements[0].text, /INSERT INTO cc\.security_events/);
});

test('audit inside a transaction calls the writer on the same client with null actor and detail', async () => {
  const statements = [];
  const client = {
    async query(text, values = []) {
      statements.push({ text, values });
      return { rows: [], rowCount: null };
    },
    release() {
      statements.push({ text: 'RELEASE', values: [] });
    },
  };
  const service = new DatabaseService({ deployment: undefined });
  service.pool = { connect: async () => client };
  await service.transaction(async (inner) => {
    await service.audit('logout', correlationId, undefined, undefined, inner);
  });
  assert.deepEqual(
    statements.map((entry) =>
      entry.text === writerSql ? 'audit' : entry.text,
    ),
    ['BEGIN', 'audit', 'COMMIT', 'RELEASE'],
  );
  const writer = statements[1];
  const [id, actor, event, correlation, detail] = writer.values;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    [actor, event, correlation, detail],
    [null, 'logout', correlationId, null],
  );
});

test('the diagnostic PostgreSQL fixture calls cc.record_security_event with its marker and keeps the read-back and rollback', async () => {
  const client = fixtureClient();
  const { service, audited, released } = diagnosticsWith(client);
  const result = await service.run('postgresql', principalId, correlationId);
  assert.equal(result.status, 'passed');
  assert.deepEqual(
    audited.map((entry) => entry.event),
    ['diagnostic-started', 'diagnostic-passed'],
  );
  assert.deepEqual(released, [['cc:diagnostics:reservation', correlationId]]);
  assert.deepEqual(
    client.statements.map((entry) => entry.text),
    [
      'BEGIN',
      writerSql,
      'SELECT id FROM cc.security_events WHERE id=$1',
      'ROLLBACK',
      'SELECT id FROM cc.security_events WHERE id=$1',
      'ROLLBACK',
    ],
  );
  assert.equal(
    client.statements.some((entry) =>
      entry.text.includes('INSERT INTO cc.security_events'),
    ),
    false,
  );
  const writer = client.statements[1];
  const [marker, actor, event, correlation, detail] = writer.values;
  assert.match(marker, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    [actor, event, correlation, detail],
    [principalId, 'diagnostic-started', correlationId, 'transaction-fixture'],
  );
  assert.deepEqual(client.statements[2].values, [marker]);
  assert.deepEqual(client.statements[4].values, [marker]);
  assert.equal(client.released, true);
});

test('the diagnostic fixture fails the check when the marker read-back misses and still rolls back', async () => {
  const client = fixtureClient({ readBackEmpty: true });
  const { service, audited } = diagnosticsWith(client);
  const result = await service.run('postgresql', principalId, correlationId);
  assert.equal(result.status, 'failed');
  assert.equal(client.statements[1].text, writerSql);
  assert.deepEqual(
    audited.map((entry) => entry.event),
    ['diagnostic-started', 'diagnostic-failed'],
  );
  assert.ok(client.statements.some((entry) => entry.text === 'ROLLBACK'));
  assert.equal(client.released, true);
});

test('the diagnostic fixture fails the check when the marker survives the rollback', async () => {
  const client = fixtureClient({ rollbackLeaked: true });
  const { service, audited } = diagnosticsWith(client);
  const result = await service.run('postgresql', principalId, correlationId);
  assert.equal(result.status, 'failed');
  assert.equal(client.statements[1].text, writerSql);
  assert.deepEqual(
    audited.map((entry) => entry.event),
    ['diagnostic-started', 'diagnostic-failed'],
  );
  assert.equal(
    client.statements.filter((entry) => entry.text === 'ROLLBACK').length,
    2,
  );
  assert.equal(client.released, true);
});
