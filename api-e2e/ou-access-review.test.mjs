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
  prepareOuAccessReview,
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

/**
 * The fake review stack of `prepareOuAccessReview`. It answers the sign-in
 * flow, the connection confirm, both full syncs, the hierarchy refresh, and
 * the seed container, and records each call in order.
 */
function reviewStack({
  state = 'granted',
  refreshStatus = 200,
  refreshText,
} = {}) {
  const publicOrigin = 'https://cc.example';
  const calls = [];
  let pendingIdentity = null;
  const json = (body, status = 200) => ({
    status,
    text: JSON.stringify(body),
    headers: {},
  });
  const identities = {
    administrator: { id: 'p-admin', displayName: 'Review administrator' },
    'tech-lee': { id: 'p-lee', displayName: 'Lee Tran' },
    'lead-diaz': { id: 'p-diaz', displayName: 'Ana Diaz' },
  };
  const request = async (url, options = {}) => {
    const target = url instanceof URL ? url : new URL(String(url));
    const path = target.pathname;
    const method = options.method ?? 'GET';
    calls.push({
      type: 'request',
      path,
      method,
      body: options.body,
      cookie: options.cookie,
      headers: options.headers,
    });
    if (path === '/api/auth/login') {
      pendingIdentity = null;
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': ['cc-oidc=1; Path=/'],
          location: 'https://provider.example/authorize?state=1',
        },
      };
    }
    if (target.origin !== publicOrigin) {
      pendingIdentity = target.searchParams.get('review_identity');
      return {
        status: 303,
        text: '',
        headers: { location: `${publicOrigin}/api/auth/callback?state=1` },
      };
    }
    if (path === '/api/auth/callback')
      return {
        status: 303,
        text: '',
        headers: {
          'set-cookie': [
            `__Host-cc-session=session-${pendingIdentity}; Path=/`,
          ],
          location: `${publicOrigin}/`,
        },
      };
    if (path === '/api/auth/session') {
      const identity = (options.cookie ?? '').replace(
        /^__Host-cc-session=session-/,
        '',
      );
      return json({
        csrfToken: 'a'.repeat(64),
        identity: {
          ...identities[identity],
          permissionVersion: 1,
          permissions: [],
        },
      });
    }
    if (path === '/api/google-connection/candidates')
      return json({ id: 'candidate-1' }, 201);
    if (path === '/api/google-connection/candidates/candidate-1/confirm')
      return json({}, 201);
    if (path === '/api/devices/sync' || path === '/api/users/sync') {
      if (method === 'POST') return json({ sync: { status: 'running' } }, 201);
      return json({ sync: { status: 'ready', failure: null } });
    }
    if (path === '/api/access/org-units/refresh')
      return {
        status: refreshStatus,
        text: refreshText ?? JSON.stringify({ state }),
        headers: {},
      };
    throw new Error(`The review stack called an unexpected path: ${path}`);
  };
  const docker = (...args) => {
    calls.push({ type: 'docker', args });
    return JSON.stringify({
      people: [
        { subject: 'tech-lee', displayName: 'Lee Tran', principalId: 'p-lee' },
        {
          subject: 'lead-diaz',
          displayName: 'Ana Diaz',
          principalId: 'p-diaz',
        },
      ],
      assignments: [],
      counts: [
        { principalId: 'p-lee', devices: 455 },
        { principalId: 'p-diaz', devices: 835 },
      ],
    });
  };
  const prepare = () =>
    prepareOuAccessReview({
      request,
      ca: 'ca',
      publicOrigin,
      issuer: 'https://issuer.example',
      mock: {
        key: { client_id: 'fixture-client-id', private_key: 'fixture-key' },
        adminEmail: 'admin@example.org',
        customerId: 'C0example',
      },
      network: 'cc-phase2-test',
      directory: '/tmp/cc-ou-test',
      configPath: '/tmp/cc-ou-test/profile.json',
      operatorPath: '/tmp/cc-ou-test/operator.json',
      secretRoot: '/tmp/cc-ou-test/secrets',
      docker,
      nodeImage: 'node:24.19.0-alpine3.23',
      repository: '/app',
      syncTimeoutSeconds: 5,
    });
  return { calls, prepare };
}

test('R2 the preparation runs both syncs, then the refresh, then the seed', async () => {
  const stack = reviewStack();
  const answer = await stack.prepare();
  assert.deepEqual(
    answer.sessions.map(({ displayName }) => displayName),
    ['Lee Tran', 'Ana Diaz'],
  );
  const syncIndex = (path, method) =>
    stack.calls.findIndex(
      (call) =>
        call.type === 'request' && call.path === path && call.method === method,
    );
  const refresh = stack.calls.findIndex(
    (call) =>
      call.type === 'request' && call.path === '/api/access/org-units/refresh',
  );
  const seed = stack.calls.findIndex((call) => call.type === 'docker');
  assert.ok(seed >= 0, 'The preparation ran no seed.');
  assert.ok(refresh >= 0, 'The preparation ran no hierarchy refresh.');
  assert.ok(seed > refresh, 'The seed ran before the hierarchy refresh.');
  for (const path of ['/api/devices/sync', '/api/users/sync']) {
    const started = syncIndex(path, 'POST');
    const ready = syncIndex(path, 'GET');
    assert.ok(started >= 0 && started < ready, `${path} did not start.`);
    assert.ok(
      ready < refresh,
      `The hierarchy refresh ran before ${path} was ready.`,
    );
  }
  assert.equal(stack.calls[refresh].method, 'POST');
  assert.deepEqual(stack.calls[refresh].body, {});
  assert.equal(
    stack.calls[refresh].cookie,
    '__Host-cc-session=session-administrator',
  );
  assert.equal(stack.calls[refresh].headers.origin, 'https://cc.example');
  assert.equal(stack.calls[refresh].headers['x-csrf-token'], 'a'.repeat(64));
});

test('R3 a refresh answer other than granted stops the preparation before the seed', async () => {
  const cases = [
    {
      label: 'state denied',
      options: { state: 'denied' },
      message: /did not answer granted: .*"state":"denied"/,
    },
    {
      label: 'state unavailable',
      options: { state: 'unavailable' },
      message: /did not answer granted: .*"state":"unavailable"/,
    },
    {
      label: 'status 503',
      options: {
        refreshStatus: 503,
        refreshText: 'The hierarchy refresh is unavailable.',
      },
      message: /answered 503: The hierarchy refresh is unavailable\./,
    },
  ];
  for (const { label, options, message } of cases) {
    const stack = reviewStack(options);
    await assert.rejects(stack.prepare(), message, label);
    assert.equal(
      stack.calls.some((call) => call.type === 'docker'),
      false,
      `${label}: the seed ran after a refused refresh.`,
    );
  }
});
