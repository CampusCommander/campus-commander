/**
 * The rehearsal of the scale check on the Admin SDK mock. The mock gets the same district as the
 * live domain. After the measurements, the rehearsal tries to write through the app, and it stops
 * the gate. A live run never loads this file, because it calls write routes of the app.
 */
import { setTimeout as delay } from 'node:timers/promises';
import {
  MOCK_GOOGLE_HOSTS,
  mockGoogle,
  mockToken,
  startAdminSdkMock,
} from './admin-sdk-mock-fixture.mjs';
import { addressOf } from './google-read-gate-fixture.mjs';
import { CheckError, ROOT, bodyOf, docker } from './scale-app-check.mjs';

const { CATEGORY, personOf, unitsOf } = await import(
  '../deployment/google-proof/scale-domain.mjs'
);

const DOMAIN = 'example.org';
const DIRECTORY = '/admin/directory/v1';
const directoryScope = (name) =>
  `https://www.googleapis.com/auth/admin.directory.${name}`;
/** A mock counts each write that it accepts in one of these routes. */
const WRITE_ROUTES = [
  ...['insert', 'update', 'patch', 'delete', 'undelete', 'makeAdmin'].map(
    (name) => `users.${name}`,
  ),
  ...['insert', 'update', 'patch', 'delete'].map((name) => `orgunits.${name}`),
  ...['insert', 'update', 'delete'].map((name) => `schemas.${name}`),
  'users.signOut',
];
const TRAP = 1000;
/** The codes of a connection that does not open. A TLS code means that something answered. */
const NO_CONNECTION = [
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
];
const WRITE_CAPABILITIES = [
  'user-changes',
  'user-schema-changes',
  'user-sign-out',
];

const listOf = (count, build) =>
  Array.from({ length: count }, (_, index) => build(index + 1));
const isEqual = (one, other) => JSON.stringify(one) === JSON.stringify(other);

/** The units and the people of the live domain. The administrator of the mock is one more account. */
export function districtFixtures(expected) {
  const people = listOf(expected.testUsers, (number) =>
    personOf(number, { domain: DOMAIN, root: ROOT }),
  );
  const units = [
    // The seed evidence counts the test root as a unit outside.
    ROOT,
    ...unitsOf(ROOT),
    ...listOf(expected.otherUnits - 1, (number) => `/Other unit ${number}`),
  ];
  const others = listOf(expected.otherUsers - 1, (number) => ({
    primaryEmail: `other-${number}@${DOMAIN}`,
    ...{ givenName: 'Other', familyName: `Account ${number}` },
    orgUnitPath: `/Other unit ${number}`,
  }));
  return {
    people,
    fixtures: {
      orgUnits: units.map((path) => ({ path })),
      users: [
        ...people.map(({ primaryEmail, name, orgUnitPath, suspended }) => ({
          ...{ primaryEmail, ...name, orgUnitPath, suspended },
        })),
        ...others,
      ],
    },
  };
}

/** Call the control API of the mock. */
async function control(mock, path, method = 'GET', body = undefined) {
  const answer = await fetch(`${mock.controlUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!answer.ok) throw new CheckError(`mock control status ${answer.status}`);
  return answer.json();
}

/** Write the category and its values straight to the mock. The fixtures of the mock hold none. */
async function fillCategory(mock, people) {
  const writer = async (scope) => {
    const token = await mockToken(mock, directoryScope(scope));
    return async (method, path, body) =>
      bodyOf(
        await mockGoogle({
          ...{ mock, host: 'admin.googleapis.com', token, method, body },
          path: `${DIRECTORY}${path}`,
        }),
      );
  };
  const fields = [
    ['House', 'STRING'],
    ['Locker', 'INT64'],
    ['Joined', 'DATE'],
    ['Bus', 'BOOL'],
    ['Clubs', 'STRING', true],
  ].map(([fieldName, fieldType, multiValued = false]) => ({
    ...{ fieldName, fieldType, displayName: `CC ${fieldName}`, multiValued },
    readAccessType: 'ADMINS_AND_SELF',
  }));
  const writeSchema = await writer('userschema');
  await writeSchema('POST', '/customer/my_customer/schemas', {
    ...{ schemaName: CATEGORY, displayName: 'CC scale', fields },
  });
  const writeUser = await writer('user');
  const waiting = [...people];
  await Promise.all(
    listOf(20, async () => {
      for (let one = waiting.pop(); one; one = waiting.pop())
        await writeUser('PATCH', `/users/${one.primaryEmail}`, {
          customSchemas: one.customSchemas,
        });
    }),
  );
}

/** Start the mock with the district. No container finds it by a Google name, except the gate. */
export async function startRehearsal({ expected, ...stack }) {
  const { people, fixtures } = districtFixtures(expected);
  const mock = await startAdminSdkMock({
    ...stack,
    ...{ tier: 'empty', delays: false, aliases: [] },
    district: {
      fixtures,
      spec: {
        ...{ tier: 'empty', seed: 'campus-commander-scale' },
        ...{ name: 'Example District', primaryDomain: DOMAIN },
      },
    },
  });
  await fillCategory(mock, people);
  // From here the mock answers with the delays of Google.
  await control(mock, '/clock', 'PUT', { delays: true });
  const faults = `/domains/${mock.customerId}/faults`;
  for (const route of WRITE_ROUTES)
    await control(mock, faults, 'POST', {
      ...{ kind: 'hang', method: `directory.${route}`, ms: 1, count: TRAP },
    });

  /** Try to write through the app. The gate must refuse each token, so the mock changes nothing. */
  const refuseWrites = async ({ api, compare, rows, customerId, gate }) => {
    const user = rows.find((row) => row.primaryEmail === `cc-test-6@${DOMAIN}`);
    const stored = async () =>
      bodyOf(
        await mockGoogle({
          ...{ mock, host: 'admin.googleapis.com' },
          path: `${DIRECTORY}/users/${user.userId}?projection=full`,
          token: await mockToken(mock, directoryScope('user.readonly')),
        }),
      );
    /** Run one try and count the tokens that the gate refused in it. */
    const refusedIn = async (work) => {
      const before = (await gate.counts()).token.refused;
      const result = await work();
      return { result, refused: (await gate.counts()).token.refused - before };
    };
    /** Confirm a preview, wait for the end of its job, and give its state and the state of its row. */
    const jobOf = async (path, preview, confirmation, rowsPath) => {
      const confirmPath = `${path}/${preview.previewId}/confirm`;
      const { displayId } = await api('POST', confirmPath, confirmation);
      for (let tries = 0; tries < 600; tries += 1) {
        const [job] = (await api('GET', `/api/jobs?jobId=${displayId}&limit=1`))
          .jobs;
        if (job?.finishedAt) {
          const page = await api('GET', `/api/jobs/${displayId}/${rowsPath}`);
          return `${job.status}, ${page.rows[0].outcome}`;
        }
        await delay(500);
      }
      throw new CheckError('a write job did not end');
    };

    const before = await stored();
    const health = await refusedIn(async () => {
      const path = '/api/google-connection/health';
      const { generation } = (await api('GET', path)).health;
      const checked = await api('POST', `${path}/check`, {
        ...{ customerId, generation, capabilities: WRITE_CAPABILITIES },
      });
      return Object.fromEntries(
        checked.health.capabilities
          .filter(({ capability }) => WRITE_CAPABILITIES.includes(capability))
          .map(({ capability, failure }) => [capability, failure]),
      );
    });
    for (const name of WRITE_CAPABILITIES)
      compare(
        `health of ${name}`,
        health.result[name],
        'delegation-not-authorized',
      );
    compare('tokens refused in the health check', health.refused, 3);

    const suspend = await refusedIn(async () => {
      const path = '/api/users/account-previews';
      const preview = await api('POST', path, {
        ...{ userId: user.userId, action: 'suspend', destination: null },
      });
      const confirmation = { digest: preview.digest, typedPhrase: null };
      return jobOf(path, preview, confirmation, 'account-rows');
    });
    compare('the Suspend', suspend.result, 'failed, failed');

    const attribute = await refusedIn(async () => {
      const path = '/api/users/attribute-previews';
      const { House: baselineValue } = user.customSchemas[CATEGORY];
      const preview = await api('POST', path, {
        edits: [
          {
            ...{ userId: user.userId, attribute: `attr:${CATEGORY}.House` },
            ...{ mode: 'set', values: ['Changed'], baselineValue },
          },
        ],
      });
      const { manifestDigest } = preview;
      const confirmation = { manifestDigest, acknowledged: true };
      return jobOf(path, preview, confirmation, 'attribute-rows');
    });
    compare('the attribute change', attribute.result, 'failed, failed');

    const isUnchanged = isEqual(await stored(), before);
    compare('the mock user is unchanged', isUnchanged, true);
    const traps = await control(mock, faults);
    const accepted = traps.reduce(
      (sum, trap) => sum + TRAP - trap.remaining,
      0,
    );
    compare('writes that the mock accepted', accepted, 0);
    return {
      health,
      suspend,
      attribute,
      isUnchanged,
      acceptedWrites: accepted,
    };
  };

  /**
   * Stop the gate. Then no app container may get an answer from a Google name. The Docker calls do
   * not block, because the edge server of the stack runs in this process.
   */
  const stopGate = async ({ api, compare, customerId, gate, containers }) => {
    await docker('stop', '-t', '1', gate.name);
    const script =
      "Promise.all(process.argv.slice(1).map((name) => fetch('https://' + name).then(() => 'answer', (error) => error.cause?.code ?? 'error'))).then((all) => console.log([...new Set(all)].join()))";
    const found = {};
    for (const [name, container] of Object.entries(containers)) {
      found[name] = await docker(
        ...['exec', container, 'node', '-e', script, ...MOCK_GOOGLE_HOSTS],
      );
      const isClosed = found[name]
        .split(',')
        .every((code) => NO_CONNECTION.includes(code));
      compare(`${name} finds no connection`, isClosed, true);
    }
    // The app permits one health check in 30 seconds.
    await delay(30_000);
    const path = '/api/google-connection/health';
    const { generation } = (await api('GET', path)).health;
    const { health } = await api('POST', `${path}/check`, {
      ...{ customerId, generation, capabilities: ['user-inventory'] },
    });
    const { failure } = health.capabilities.find(
      ({ capability }) => capability === 'user-inventory',
    );
    compare('the app gets an answer without the gate', failure === null, false);
    return { ...found, health: failure };
  };

  const address = addressOf({ ...stack, name: mock.name });
  return {
    upstream: { address, ca: mock.ca },
    google: { keyFile: mock.keyFile, subject: mock.adminEmail, domain: DOMAIN },
    refuseWrites,
    stopGate,
  };
}
