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
import {
  reviewIdentities,
  reviewIdentityPage,
} from './client-review-identity.mjs';
import {
  OU_ACCESS_SPEC,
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
const SCENARIO_ENV = { ...REVIEW_ENV, CC_REVIEW_SCENARIO: 'ou-access' };

const APPROVED_UNITS = [
  '/Schools/Smith',
  '/Schools/Smith/Students',
  '/Schools/Smith/Staff',
  '/Schools/Jones',
  '/Schools/Jones/Students',
  '/District Office',
];
const APPROVED_DEVICES = [
  ['/Schools/Smith/Students', 420],
  ['/Schools/Smith/Staff', 35],
  ['/Schools/Jones/Students', 380],
  ['/District Office', 12],
];
const APPROVED_TOTAL = 847;

test('F1 the fixture domain holds the six units and 847 devices', () => {
  const fixtures = ouAccessFixtures();
  assert.deepEqual(
    fixtures.orgUnits.map(({ path }) => path),
    APPROVED_UNITS,
  );
  assert.equal(fixtures.devices.length, APPROVED_TOTAL);
  for (const [path, count] of APPROVED_DEVICES)
    assert.equal(
      fixtures.devices.filter((device) => device.orgUnitPath === path).length,
      count,
      path,
    );
  assert.ok(fixtures.devices.every((device) => device.status === 'ACTIVE'));
  const serials = fixtures.devices.map(({ serialNumber }) => serialNumber);
  assert.equal(new Set(serials).size, APPROVED_TOTAL);
  // The same call builds the same file, so every run serves the same data.
  assert.deepEqual(ouAccessFixtures(), fixtures);
});

test('S1 the switch refuses every conflicting run and answers null unset', () => {
  assert.equal(reviewScenario({}), null);
  assert.equal(reviewScenario(REVIEW_ENV), null);
  assert.equal(reviewScenario(SCENARIO_ENV), 'ou-access');
  const cases = [
    [{ CC_REVIEW_SCENARIO: 'other' }, /must be unset or ou-access/],
    [{ CC_REVIEW_SCENARIO: 'ou-access' }, /requires CC_CLIENT_REVIEW=1/],
    [
      { CC_REVIEW_SCENARIO: 'ou-access', CC_CLIENT_REVIEW: '1' },
      /requires CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock/,
    ],
    [
      { ...SCENARIO_ENV, CC_CLIENT_REVIEW_GOOGLE: 'google' },
      /requires CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock/,
    ],
    [
      { ...SCENARIO_ENV, CC_MOCK_INTEGRATION: '1' },
      /refuses CC_MOCK_INTEGRATION/,
    ],
    [{ ...SCENARIO_ENV, CC_MOCK_TIER: 'small' }, /refuses CC_MOCK_TIER/],
  ];
  for (const [env, message] of cases)
    assert.throws(() => reviewScenario(env), { message });
  // The timing pass runs this scenario, so the scenario accepts its switch (S1 design 5).
  assert.equal(
    reviewScenario({ ...SCENARIO_ENV, CC_ENTITY_KIT_TIMING: '1' }),
    'ou-access',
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
    assert.equal(fixtures.devices.length, APPROVED_TOTAL);
    assert.equal((await stat(scenario.fixtureFile)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('R1 the chooser holds five buttons and the two scoped names', async () => {
  // The provider maps each new subject to its display name.
  assert.equal(reviewIdentities.get('tech-lee'), 'Lee Tran');
  assert.equal(reviewIdentities.get('lead-diaz'), 'Ana Diaz');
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
