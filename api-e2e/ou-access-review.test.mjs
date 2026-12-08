import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MOCK_DISTRICT_NAME,
  MOCK_PRIMARY_DOMAIN,
  MOCK_RATES,
  MOCK_SEED,
  writeMockConfiguration,
} from './admin-sdk-mock-fixture.mjs';
import { reviewIdentityPage } from './client-review-identity.mjs';
import {
  OU_ACCESS_DEVICE_COUNTS,
  OU_ACCESS_DEVICE_TOTAL,
  OU_ACCESS_SPEC,
  OU_ACCESS_UNITS,
  ouAccessFixtures,
  reviewScenario,
} from './ou-access-review.mjs';

/**
 * The scenario data, the switch, the targets, the default configuration, and
 * the review identities of S1 design section 3.12 (scope item 10).
 */

const REVIEW_ENV = {
  CC_CLIENT_REVIEW: '1',
  CC_CLIENT_REVIEW_GOOGLE: 'admin-sdk-mock',
};

test('F1 the fixture domain holds the six units and 847 devices', () => {
  const fixtures = ouAccessFixtures();
  assert.deepEqual(
    fixtures.orgUnits.map(({ path }) => path),
    OU_ACCESS_UNITS,
  );
  assert.equal(OU_ACCESS_UNITS.length, 6);
  assert.equal(fixtures.devices.length, OU_ACCESS_DEVICE_TOTAL);
  for (const { path, count } of OU_ACCESS_DEVICE_COUNTS)
    assert.equal(
      fixtures.devices.filter((device) => device.orgUnitPath === path).length,
      count,
      path,
    );
  assert.ok(fixtures.devices.every((device) => device.status === 'ACTIVE'));
  const serials = fixtures.devices.map(({ serialNumber }) => serialNumber);
  assert.equal(new Set(serials).size, OU_ACCESS_DEVICE_TOTAL);
  // The same call builds the same file, so every run serves the same data.
  assert.deepEqual(ouAccessFixtures(), fixtures);
});

test('S1 the switch refuses every conflicting run and answers null unset', () => {
  assert.equal(reviewScenario({}), null);
  assert.equal(reviewScenario(REVIEW_ENV) === null, true);
  assert.equal(
    reviewScenario({ ...REVIEW_ENV, CC_REVIEW_SCENARIO: 'ou-access' }),
    'ou-access',
  );
  assert.throws(() => reviewScenario({ CC_REVIEW_SCENARIO: 'other' }));
  assert.throws(() => reviewScenario({ CC_REVIEW_SCENARIO: 'ou-access' }));
  assert.throws(() =>
    reviewScenario({
      CC_REVIEW_SCENARIO: 'ou-access',
      CC_CLIENT_REVIEW_GOOGLE: 'admin-sdk-mock',
    }),
  );
  assert.throws(() =>
    reviewScenario({
      ...REVIEW_ENV,
      CC_REVIEW_SCENARIO: 'ou-access',
      CC_MOCK_INTEGRATION: '1',
    }),
  );
  assert.throws(() =>
    reviewScenario({
      ...REVIEW_ENV,
      CC_REVIEW_SCENARIO: 'ou-access',
      CC_ENTITY_KIT_TIMING: '1',
    }),
  );
  assert.throws(() =>
    reviewScenario({
      ...REVIEW_ENV,
      CC_REVIEW_SCENARIO: 'ou-access',
      CC_MOCK_TIER: 'small',
    }),
  );
});

test('S2 only the scenario target sets the review scenario', async () => {
  const project = JSON.parse(await readFile('api-e2e/project.json', 'utf8'));
  const named = Object.entries(project.targets)
    .filter(
      ([, target]) => target.options?.env?.CC_REVIEW_SCENARIO !== undefined,
    )
    .map(([name]) => name);
  assert.deepEqual(named, ['client-review-ou-access']);
  const target = project.targets['client-review-ou-access'].options;
  assert.equal(target.command, 'node api-e2e/auth.test.mjs');
  assert.equal(target.env.CC_REVIEW_SCENARIO, 'ou-access');
  assert.equal(target.env.CC_MOCK_TIER_DEFAULT, undefined);
});

test('S3 the default configuration holds no fixtures key and the base spec', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-ou-review-'));
  try {
    const base = await writeMockConfiguration({
      directory,
      tier: 'small',
      delays: true,
    });
    const baseConfig = JSON.parse(await readFile(base.configFile, 'utf8'));
    assert.equal('fixtures' in baseConfig.domains[0], false);
    assert.deepEqual(baseConfig.domains[0].spec, {
      tier: 'small',
      seed: MOCK_SEED,
      name: MOCK_DISTRICT_NAME,
      primaryDomain: MOCK_PRIMARY_DOMAIN,
      rates: MOCK_RATES,
      customSchemas: true,
    });

    const scenario = await writeMockConfiguration({
      directory,
      tier: 'small',
      delays: true,
      scenario: 'ou-access',
    });
    const scenarioConfig = JSON.parse(
      await readFile(scenario.configFile, 'utf8'),
    );
    assert.equal(scenarioConfig.domains[0].fixtures, 'ou-access-fixtures.json');
    assert.deepEqual(scenarioConfig.domains[0].spec, OU_ACCESS_SPEC);
    assert.equal(scenario.tier, 'empty');
    const fixtures = JSON.parse(await readFile(scenario.fixtureFile, 'utf8'));
    assert.equal(fixtures.devices.length, OU_ACCESS_DEVICE_TOTAL);
    assert.equal((await stat(scenario.fixtureFile)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('R1 the chooser holds five buttons and the two scoped names', async () => {
  const page = await reviewIdentityPage(new URLSearchParams());
  const buttons = [
    ...page.matchAll(
      /<button type="submit" name="review_identity" value="([^"]+)">([^<]+)<\/button>/g,
    ),
  ].map((match) => [match[1], match[2]]);
  assert.deepEqual(buttons, [
    ['administrator', 'Sign in as review administrator'],
    ['review-recipient', 'Sign in as review recipient'],
    ['review-observer', 'Sign in as review observer'],
    ['tech-lee', 'Sign in as Lee Tran'],
    ['lead-diaz', 'Sign in as Ana Diaz'],
  ]);
});
