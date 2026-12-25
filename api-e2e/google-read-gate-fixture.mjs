import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MOCK_GOOGLE_HOSTS } from './admin-sdk-mock-fixture.mjs';

const LIVE = ['CC_SCALE_KEY_FILE', 'CC_SCALE_SUBJECT', 'CC_SCALE_DOMAIN'];

/**
 * The settings of the mode `read-gate`, or null in another mode. The three variables of a live run
 * belong together. Without them the run is the rehearsal on the Admin SDK mock. No message holds a
 * value, because the values name the key and an administrator.
 */
export function readGateSettings(env = process.env) {
  if (env.CC_CLIENT_REVIEW_GOOGLE !== 'read-gate') return null;
  assert.equal(
    env.CC_CLIENT_REVIEW,
    '1',
    'CC_CLIENT_REVIEW_GOOGLE=read-gate requires CC_CLIENT_REVIEW=1.',
  );
  for (const name of [
    'CC_MOCK_INTEGRATION',
    'CC_ENTITY_KIT_TIMING',
    'CC_REVIEW_SCENARIO',
  ])
    assert.equal(env[name], undefined, `The mode read-gate refuses ${name}.`);
  const card = env.CC_CARD ?? '';
  assert.ok(/^[\w-]+$/.test(card), 'CC_CARD must name the card of this run.');
  const given = LIVE.filter((name) => env[name]);
  assert.ok(
    given.length === 0 || given.length === LIVE.length,
    `A live run needs each one of ${LIVE.join(', ')}.`,
  );
  const [keyFile, subject, domain] = LIVE.map((name) => env[name]);
  return { card, live: given.length > 0 ? { keyFile, subject, domain } : null };
}

/** The same Docker command, with the label of the card on each container and network that it makes. */
export function labelled(card, args) {
  const at = args[0] === 'run' ? 1 : args[1] === 'create' ? 2 : 0;
  if (!card || at === 0) return args;
  return [
    ...args.slice(0, at),
    ...['--label', `cc.card=${card}`],
    ...args.slice(at),
  ];
}

/**
 * Create a CA for one day and one certificate for the five Google names. The key of the CA goes at
 * once, so nobody signs a second certificate with it.
 */
export async function createGateCertificates(directory) {
  const file = (name) => join(directory, name);
  const create = (name, subject, ...options) =>
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
        ...['-keyout', file(`${name}.key`), '-out', file(`${name}.crt`)],
        ...['-subj', `/CN=${subject}`, ...options],
      ],
      { stdio: 'ignore' },
    );
  create('ca', 'Read gate CA');
  create(
    ...['tls', 'Read gate', '-CA', file('ca.crt'), '-CAkey', file('ca.key')],
    '-addext',
    `subjectAltName=${MOCK_GOOGLE_HOSTS.map((host) => `DNS:${host}`).join()}`,
  );
  await rm(file('ca.key'));
  const [ca, key, cert] = await Promise.all(
    ['ca.crt', 'tls.key', 'tls.crt'].map((name) => readFile(file(name))),
  );
  return { ca, key, cert };
}

/** The Docker options that give each Google name one address. No name server answers for them then. */
export const googleHosts = (address) =>
  MOCK_GOOGLE_HOSTS.flatMap((host) => ['--add-host', `${host}:${address}`]);

/** The address of a container in the network of the run. */
export function addressOf({ docker, network, name }) {
  const address = docker(
    'inspect',
    '-f',
    `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
    name,
  );
  assert.match(address, /^\d+\.\d+\.\d+\.\d+$/, 'A container has no address.');
  return address;
}

/**
 * Start the gate in a container of the run. A rehearsal gives `upstream`, the address and the CA of
 * the mock. Without it the gate finds the real Google by its name.
 */
export async function startReadGate({
  docker,
  directory,
  network,
  names,
  nodeImage,
  upstream = null,
}) {
  const name = `${network}-gate`;
  names.push(name);
  const root = join(directory, 'read-gate');
  await mkdir(root, { mode: 0o700 });
  const { ca } = await createGateCertificates(root);
  if (upstream) await writeFile(join(root, 'upstream.crt'), upstream.ca);
  docker(
    ...['run', '-d', '--name', name, '--network', network, '--read-only'],
    ...['--user', `${process.getuid()}:${process.getgid()}`],
    ...['-p', '127.0.0.1::8080', '-v', `${root}:/gate:ro`],
    '-v',
    `${process.cwd()}/api-e2e/google-read-gate.mjs:/app/google-read-gate.mjs:ro`,
    ...(upstream
      ? [
          ...googleHosts(upstream.address),
          ...['-e', 'NODE_EXTRA_CA_CERTS=/gate/upstream.crt'],
        ]
      : []),
    ...[nodeImage, 'node', '/app/google-read-gate.mjs', '/gate'],
  );
  /** The counts of all requests until now. The host port changes when the container starts again. */
  const counts = async () => {
    const port = docker('port', name, '8080/tcp').split(':').at(-1);
    return (await fetch(`http://127.0.0.1:${port}`)).json();
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await counts();
      break;
    } catch {
      assert.ok(attempt < 100, 'The read gate did not start.');
      await delay(100);
    }
  }
  const address = addressOf({ docker, network, name });
  return { name, address, ca, hosts: googleHosts(address), counts };
}
