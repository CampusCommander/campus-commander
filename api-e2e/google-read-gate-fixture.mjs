import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MOCK_GOOGLE_HOSTS } from './admin-sdk-mock-fixture.mjs';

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
