/**
 * The identity keys of OU slice S1 (S1 design :206, EC13).
 *
 * Both keys carry defaults, so every parser of a built identity keeps working. The coverage
 * list holds at most one entry per asset action, and the scope revision is a positive integer.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSET_ACTIONS } from './access.ts';
import { identitySchema } from './application-contracts.ts';

const person = {
  id: '11111111-1111-4111-8111-111111111111',
  displayName: 'Test person',
  permissions: ['identity:read'],
  permissionVersion: 4,
  preferences: { theme: 'system', navigationCollapsed: false },
};

const coverage = (action) => ({ action, coverage: 'all' });

test('C1: an identity without both keys parses to the two defaults', () => {
  const identity = identitySchema.parse(person);
  assert.deepEqual(identity.assetCoverage, []);
  assert.equal(identity.scopeRevision, 1);
});

test('C2: sixteen coverage entries pass and a seventeenth refuses', () => {
  assert.equal(ASSET_ACTIONS.length, 16);
  const full = identitySchema.parse({
    ...person,
    assetCoverage: ASSET_ACTIONS.map(coverage),
  });
  assert.deepEqual(
    full.assetCoverage.map((entry) => entry.action),
    [...ASSET_ACTIONS],
  );
  assert.throws(
    () =>
      identitySchema.parse({
        ...person,
        assetCoverage: [
          ...ASSET_ACTIONS.map(coverage),
          coverage('devices:read'),
        ],
      }),
    /too big|at most/i,
  );
});

test('C2: an unknown action, a coverage none, and an extra key each refuse', () => {
  assert.throws(() =>
    identitySchema.parse({
      ...person,
      assetCoverage: [{ action: 'billing:read', coverage: 'all' }],
    }),
  );
  assert.throws(() =>
    identitySchema.parse({
      ...person,
      assetCoverage: [{ action: 'devices:read', coverage: 'none' }],
    }),
  );
  assert.throws(() =>
    identitySchema.parse({
      ...person,
      assetCoverage: [
        { action: 'devices:read', coverage: 'all', label: 'Device Read' },
      ],
    }),
  );
});

test('C3: the scope revision refuses zero, a negative value, and a fraction', () => {
  for (const scopeRevision of [0, -1, 1.5]) {
    assert.throws(
      () => identitySchema.parse({ ...person, scopeRevision }),
      undefined,
      `scopeRevision ${scopeRevision} passes`,
    );
  }
});
