/**
 * The OU-scoped access review scenario (S1 design sections 3.12 and 4, EC15).
 *
 * The scenario serves the fixture domain of
 * `docs/research/ou-scoped-access-planning-baseline.md` section 8 on the
 * Admin SDK mock. The harness then runs both full syncs as the review
 * administrator, refreshes the OrgUnit hierarchy, and seeds the two scoped
 * people through the access save functions.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** The environment variable of the review scenario. */
export const REVIEW_SCENARIO_VARIABLE = 'CC_REVIEW_SCENARIO';
/** The one scenario of this card. */
export const OU_ACCESS_SCENARIO = 'ou-access';

/** The domain specification of the fixture domain (EC15). */
export const OU_ACCESS_SPEC = {
  tier: 'empty',
  seed: 'campus-commander-ou-access',
  name: 'Example District',
  primaryDomain: 'example.org',
};

/** The six OrgUnit paths of baseline section 8. */
export const OU_ACCESS_UNITS = [
  '/Schools/Smith',
  '/Schools/Smith/Students',
  '/Schools/Smith/Staff',
  '/Schools/Jones',
  '/Schools/Jones/Students',
  '/District Office',
];

/** The device count of each baseline OrgUnit. */
export const OU_ACCESS_DEVICE_COUNTS = [
  { path: '/Schools/Smith/Students', count: 420 },
  { path: '/Schools/Smith/Staff', count: 35 },
  { path: '/Schools/Jones/Students', count: 380 },
  { path: '/District Office', count: 12 },
];

/** The device count of the fixture domain. */
export const OU_ACCESS_DEVICE_TOTAL = 847;

/** The identity subjects of the two seeded people, in pair order. */
export const OU_ACCESS_SUBJECTS = ['tech-lee', 'lead-diaz'];

/**
 * The fixtures file of the fixture domain. The mock creates each missing
 * parent unit, so `/Schools` needs no entry. Every serial number and every
 * value is made up, and every run builds the same file.
 */
export function ouAccessFixtures() {
  const orgUnits = OU_ACCESS_UNITS.map((path) => ({ path }));
  const devices = [];
  let serial = 0;
  for (const { path, count } of OU_ACCESS_DEVICE_COUNTS) {
    for (let index = 0; index < count; index += 1) {
      serial += 1;
      devices.push({
        serialNumber: `CC-OU-${String(serial).padStart(4, '0')}`,
        status: 'ACTIVE',
        orgUnitPath: path,
      });
    }
  }
  return { orgUnits, devices };
}

/**
 * Answer the review scenario of the environment. An unset variable answers
 * null, `ou-access` answers its name, and every other value throws. The
 * scenario refuses a conflicting run, so a mixed stack never starts.
 */
export function reviewScenario(env = process.env) {
  const value = env[REVIEW_SCENARIO_VARIABLE];
  if (value === undefined) return null;
  if (value !== OU_ACCESS_SCENARIO)
    throw new Error(
      `${REVIEW_SCENARIO_VARIABLE} must be unset or ${OU_ACCESS_SCENARIO}.`,
    );
  if (env.CC_CLIENT_REVIEW !== '1')
    throw new Error(
      `${REVIEW_SCENARIO_VARIABLE}=${OU_ACCESS_SCENARIO} requires CC_CLIENT_REVIEW=1.`,
    );
  if (env.CC_CLIENT_REVIEW_GOOGLE !== 'admin-sdk-mock')
    throw new Error(
      `${REVIEW_SCENARIO_VARIABLE}=${OU_ACCESS_SCENARIO} requires CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock.`,
    );
  for (const name of ['CC_MOCK_INTEGRATION'])
    if (env[name] !== undefined)
      throw new Error(
        `${REVIEW_SCENARIO_VARIABLE}=${OU_ACCESS_SCENARIO} refuses ${name}.`,
      );
  if (env.CC_MOCK_TIER !== undefined)
    throw new Error(
      `${REVIEW_SCENARIO_VARIABLE}=${OU_ACCESS_SCENARIO} refuses CC_MOCK_TIER.`,
    );
  return OU_ACCESS_SCENARIO;
}

/**
 * Refresh the OrgUnit hierarchy as the review administrator.
 *
 * The full device and user syncs no longer write `cc.org_units`; the
 * `orgUnitSync` job writes it. The preparation calls this route after both
 * syncs are `ready` and before the seed. The route must answer status 200 and
 * state `granted`.
 */
export async function refreshOrgUnitHierarchy(call) {
  const refreshed = await call('/api/access/org-units/refresh', {
    method: 'POST',
    body: {},
  });
  assert.equal(
    refreshed.status,
    200,
    `The OrgUnit hierarchy refresh answered ${refreshed.status}: ${refreshed.text}`,
  );
  let answer;
  try {
    answer = JSON.parse(refreshed.text);
  } catch {
    assert.fail(
      `The OrgUnit hierarchy refresh returned no JSON: ${refreshed.text}`,
    );
  }
  assert.equal(
    answer?.state,
    'granted',
    `The OrgUnit hierarchy refresh did not answer granted: ${refreshed.text}`,
  );
}

/**
 * Prepare the scenario on a running review stack.
 *
 * The function follows the setup of `measureEntityKitTiming` in
 * `api-e2e/entity-kit-timing.mjs`: it signs in as the review administrator,
 * connects the mock credential, and waits for both full syncs. It then
 * refreshes the OrgUnit hierarchy and requires state `granted`. It then runs
 * the seed in a container on the review network, in the form of the timing
 * seed in `api-e2e/auth.test.mjs`, and signs in as each seeded person. It
 * answers the seed answer and both session reads.
 */
export async function prepareOuAccessReview({
  request,
  ca,
  publicOrigin,
  issuer,
  mock,
  network,
  directory,
  configPath,
  operatorPath,
  secretRoot,
  docker,
  nodeImage,
  repository = process.cwd(),
  syncTimeoutSeconds = Number(process.env.CC_MOCK_SYNC_TIMEOUT_SECONDS ?? 3600),
}) {
  const session = { cookie: null, csrfToken: null };

  /** Sign in through the simulated provider and keep the session. */
  const signIn = async (identity) => {
    const start = await request(`${publicOrigin}/api/auth/login`, { ca });
    assert.equal(start.status, 303, start.text);
    const cookie = start.headers['set-cookie'][0].split(';')[0];
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('review_identity', identity);
    const granted = await request(authorize, { ca });
    assert.equal(granted.status, 303, granted.text);
    const finish = await request(new URL(granted.headers.location), {
      ca,
      cookie,
    });
    assert.equal(finish.status, 303, finish.text);
    const sessionCookie = finish.headers['set-cookie']
      ?.find((entry) => entry.startsWith('__Host-cc-session='))
      ?.split(';')[0];
    assert.ok(sessionCookie, 'The review sign-in returned no session.');
    const active = JSON.parse(
      (
        await request(`${publicOrigin}/api/auth/session`, {
          ca,
          cookie: sessionCookie,
        })
      ).text,
    );
    session.cookie = sessionCookie;
    session.csrfToken = active.csrfToken;
  };

  const headers = () => ({
    origin: publicOrigin,
    'x-csrf-token': session.csrfToken,
  });
  const call = (path, options = {}) =>
    request(`${publicOrigin}${path}`, {
      ca,
      cookie: session.cookie,
      ...options,
      headers: { ...headers(), ...options.headers },
    });

  await signIn('administrator');
  const staged = await call('/api/google-connection/candidates', {
    method: 'POST',
    body: {
      id: randomUUID(),
      clientId: mock.key.client_id,
      subject: mock.adminEmail,
      serviceAccount: mock.key,
    },
  });
  assert.equal(staged.status, 201, staged.text);
  const confirmed = await call(
    `/api/google-connection/candidates/${JSON.parse(staged.text).id}/confirm`,
    {
      method: 'POST',
      body: { customerId: mock.customerId, confirmed: true },
    },
  );
  assert.ok([200, 201].includes(confirmed.status), confirmed.text);

  for (const entity of ['devices', 'users']) {
    const started = await call(`/api/${entity}/sync`, {
      method: 'POST',
      body: {},
    });
    assert.ok([200, 201].includes(started.status), started.text);
    const deadline = Date.now() + syncTimeoutSeconds * 1000;
    for (;;) {
      const answer = await call(`/api/${entity}/sync`);
      assert.equal(answer.status, 200, answer.text);
      const state = JSON.parse(answer.text).sync;
      if (state.status !== 'running') {
        assert.equal(state.status, 'ready', JSON.stringify(state));
        assert.equal(state.failure, null, JSON.stringify(state));
        break;
      }
      assert.ok(
        Date.now() < deadline,
        `The ${entity} sync did not settle within ${syncTimeoutSeconds} s.`,
      );
      await delay(2000);
    }
  }

  await refreshOrgUnitHierarchy(call);

  const seed = JSON.parse(
    docker(
      'run',
      '--rm',
      '--network',
      network,
      '--user',
      `${process.getuid()}:${process.getgid()}`,
      '--workdir',
      '/app',
      '-v',
      `${repository}:/app:ro`,
      '-v',
      `${directory}:${directory}:ro`,
      '-v',
      `${secretRoot}:/run/secrets:ro`,
      nodeImage,
      'node',
      'deployment/operations/seed-access.mjs',
      configPath,
      operatorPath,
      '--mock-control',
      'http://admin-sdk-mock:8080',
      ...OU_ACCESS_SUBJECTS.flatMap((subject) => [
        '--issuer',
        issuer,
        '--subject',
        subject,
      ]),
    ),
  );

  const sessions = [];
  for (const person of seed.people) {
    await signIn(person.subject);
    const answer = await call('/api/auth/session');
    assert.equal(answer.status, 200, answer.text);
    const active = JSON.parse(answer.text);
    assert.equal(active.identity.displayName, person.displayName);
    assert.equal(active.identity.id, person.principalId);
    sessions.push({
      principalId: active.identity.id,
      displayName: active.identity.displayName,
      permissionVersion: active.identity.permissionVersion,
      permissions: active.identity.permissions,
    });
  }

  return { seed, sessions };
}
