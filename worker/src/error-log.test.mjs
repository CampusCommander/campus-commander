import assert from 'node:assert/strict';
import test from 'node:test';
import {
  protectSecretValue,
  swallowedErrorLine,
  warnSwallowedError,
} from './error-log.ts';

test('a worker warning redacts a credential that a native parser quoted', () => {
  const marker = 'example-worker-credential-4321';
  protectSecretValue(marker);
  let failure;
  try {
    JSON.parse(marker);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof SyntaxError);

  const line = swallowedErrorLine('EntitySync', failure, 'correlation-example');
  const fields = JSON.parse(line);
  assert.equal(fields.context, 'EntitySync');
  assert.equal(fields.correlationId, 'correlation-example');
  for (const text of [marker, marker.slice(0, 10)])
    assert.ok(
      !line.includes(text),
      `the warning holds a credential value: ${text}`,
    );
  assert.ok(
    !swallowedErrorLine(
      'EntitySync',
      new Error(`credential ${marker} rejected`),
    ).includes(marker),
  );
});

test('a worker warning drops the message line from the stack', () => {
  const line = swallowedErrorLine(
    'EntitySync',
    new TypeError('the cache write failed'),
  );
  const fields = JSON.parse(line);

  assert.equal(fields.message, 'the cache write failed');
  assert.match(fields.stack, /at /);
  assert.ok(!fields.stack.includes('the cache write failed'));
});

test('a worker warning redacts an unregistered token by shape', () => {
  const marker = 'opaque-fixture-value-998877';
  const line = swallowedErrorLine(
    'EntitySync',
    new Error(`cache key ${marker} rejected`),
  );

  assert.ok(!line.includes(marker));
});

test('a worker warning keeps a PostgreSQL code and drops detail and where', () => {
  const detail = 'Key (tenant_id)=(example-tenant) already exists.';
  const where = 'SQL statement "UPDATE cc.devices SET ..."';
  const line = swallowedErrorLine(
    'EntitySync',
    Object.assign(new Error(`duplicate ${detail} ${where}`), {
      code: '23505',
      detail,
      where,
      parameters: ['example-parameter'],
    }),
  );
  const fields = JSON.parse(line);

  assert.equal(fields.code, '23505');
  assert.equal(fields.detail, undefined);
  assert.equal(fields.where, undefined);
  for (const text of [detail, where, 'example-parameter'])
    assert.ok(!line.includes(text), `the warning holds a value: ${text}`);
});

test('warnSwallowedError writes the redacted line through console.warn', () => {
  const marker = 'example-worker-credential-4321';
  protectSecretValue(marker);
  const calls = [];
  const original = console.warn;
  console.warn = (line) => calls.push(String(line));
  try {
    warnSwallowedError(
      'EntitySync',
      new Error(`credential ${marker} rejected`),
      'correlation-example',
    );
  } finally {
    console.warn = original;
  }

  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0]).context, 'EntitySync');
  assert.ok(!calls[0].includes(marker));
});

test('a worker warning drops a PostgreSQL detail longer than the collection limit', () => {
  const detail =
    'The stored device record changed before the update completed. '.repeat(12);
  const where = 'SQL statement "UPDATE cc.devices SET ..."';
  const line = swallowedErrorLine(
    'EntitySync',
    Object.assign(new Error(`duplicate key ${detail}`), {
      code: '23505',
      detail,
      where,
      parameters: ['example-parameter-value'],
    }),
  );
  const fields = JSON.parse(line);

  assert.equal(fields.code, '23505');
  for (const text of [detail, 'The stored device record', where])
    assert.ok(!line.includes(text), `the warning holds a value: ${text}`);
});

test('a worker warning holds a short credential whole', () => {
  const credential = 'x9q';
  protectSecretValue(credential);
  let failure;
  try {
    JSON.parse(credential);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof SyntaxError);

  const line = swallowedErrorLine('EntitySync', failure);
  assert.ok(!line.includes(credential));
});

test('a worker warning protects a decoded value of structured credential bytes', () => {
  const field = 'pass' + 'word';
  const value = 'plover';
  protectSecretValue(
    Buffer.from(
      JSON.stringify({ username: 'example-user', [field]: value }),
      'utf8',
    ),
  );

  const line = swallowedErrorLine(
    'EntitySync',
    new TypeError(`credential rejected: ${value}`),
  );

  assert.ok(
    !line.includes(value),
    'the warning holds a decoded credential value',
  );
});

test('a worker warning keeps no line of a multiline credential in the stack', () => {
  const value = 'prefix\n    at wrapped (example:1:1)\nwillow';
  protectSecretValue(value);
  const line = swallowedErrorLine(
    'EntitySync',
    new Error(`operation failed: ${value}`),
  );
  const fields = JSON.parse(line);

  assert.equal(fields.message, 'operation failed: [redacted]');
  assert.match(fields.stack, /at /);
  for (const text of ['prefix', 'wrapped', 'willow'])
    assert.ok(!line.includes(text), `the warning holds a line: ${text}`);
});
