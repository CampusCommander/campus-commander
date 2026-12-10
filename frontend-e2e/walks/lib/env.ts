/**
 * The environment of the review walk, and its guards.
 *
 * The walk reads five variables and nothing else. It never reads a container name or a
 * runtime record. Every value comes from the start banner of
 * `api-e2e:client-review-mock`, so a walk can run against that stack alone.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax, so the Node unit
 * tests load it by type stripping.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The variable that names the HTTPS address of the application. Banner line `Client review:`. */
export const REVIEW_URL_VARIABLE = 'CC_REVIEW_URL';
/** The variable that names the mock control port. Banner line `Mock control URL:`. */
export const CONTROL_PORT_VARIABLE = 'CC_MOCK_CONTROL_PORT';
/** The variable that names the mock credential file. Banner line `Mock service-account file to import:`. */
export const KEY_FILE_VARIABLE = 'CC_MOCK_KEY_FILE';
/** The variable that names the delegated administrator. Banner line `Delegated admin email:`. */
export const ADMIN_EMAIL_VARIABLE = 'CC_MOCK_ADMIN_EMAIL';
/** The variable that names the published Google port of the mock. Banner line `Mock Google port:`. */
export const GOOGLE_PORT_VARIABLE = 'CC_MOCK_GOOGLE_PORT';
/** The variable that names the CA certificate file of the mock. Banner line `Mock CA file:`. */
export const CA_FILE_VARIABLE = 'CC_MOCK_CA_FILE';
/** The variable that names the screenshot and report folder. It has no banner line. */
export const SHOTS_VARIABLE = 'CC_WALK_SHOTS';

/** The banner line of each variable, so a failure names what to copy from the start banner. */
export const BANNER_LINE: Record<string, string> = {
  [REVIEW_URL_VARIABLE]: 'Client review:',
  [CONTROL_PORT_VARIABLE]: 'Mock control URL:',
  [KEY_FILE_VARIABLE]: 'Mock service-account file to import:',
  [ADMIN_EMAIL_VARIABLE]: 'Delegated admin email:',
  [GOOGLE_PORT_VARIABLE]: 'Mock Google port:',
  [CA_FILE_VARIABLE]: 'Mock CA file:',
  [SHOTS_VARIABLE]: 'none',
};

/** The hosts a walk accepts. Any other host could be a real installation. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost'];

/** The five values of one walk. */
export interface WalkEnvironment {
  reviewUrl: string;
  controlPort: string;
  keyFile: string;
  adminEmail: string;
  shots: string;
}

/** The workspace root: the nearest parent that holds `nx.json`, or the current directory. */
export function workspaceRoot(from?: string): string {
  let directory = from ?? process.cwd();
  for (let step = 0; step < 8; step++) {
    if (existsSync(path.join(directory, 'nx.json'))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return from ?? process.cwd();
}

/** The UTC start time of a run, as a folder name. */
export function runStamp(now?: Date): string {
  const value = now ?? new Date();
  return value
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[:]/g, '-');
}

/**
 * Answer the origin of `CC_REVIEW_URL`. The value must name `https` and a loopback host.
 *
 * A walk against a real installation sends Refresh calls to the real Google, so any other value
 * stops the run before any browser starts.
 */
export function reviewUrl(value: string | undefined): string {
  const text = (value ?? '').trim();
  if (!text)
    throw new Error(
      `${REVIEW_URL_VARIABLE} is empty. Set it to the address on the "${BANNER_LINE[REVIEW_URL_VARIABLE]}" line.`,
    );
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(
      `${REVIEW_URL_VARIABLE} is not an address: ${text}. Set it to the address on the "${BANNER_LINE[REVIEW_URL_VARIABLE]}" line.`,
    );
  }
  if (parsed.protocol !== 'https:')
    throw new Error(
      `${REVIEW_URL_VARIABLE} must name https, and it names ${parsed.protocol}. The walk sends Refresh calls to the only stack that owns the address.`,
    );
  if (!LOOPBACK_HOSTS.includes(parsed.hostname))
    throw new Error(
      `${REVIEW_URL_VARIABLE} must name the host 127.0.0.1 or localhost, and it names ${parsed.hostname}. A walk against another host sends Refresh calls to a real Google customer.`,
    );
  return parsed.origin;
}

/**
 * Answer the control port of the mock. The value must hold digits only.
 *
 * An empty port sends a control call to the real Google, so the guard runs before the first
 * network call of every mock helper.
 */
export function controlPort(value: string | undefined): string {
  const text = (value ?? '').trim();
  if (!text)
    throw new Error(
      `${CONTROL_PORT_VARIABLE} is empty. Set it to the port at the end of the "${BANNER_LINE[CONTROL_PORT_VARIABLE]}" line. An empty port would send the call to the real Google.`,
    );
  if (!/^[0-9]+$/.test(text))
    throw new Error(
      `${CONTROL_PORT_VARIABLE} must hold the port digits only, and it holds ${text}. Copy the value from the "${BANNER_LINE[CONTROL_PORT_VARIABLE]}" line.`,
    );
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(
      `${CONTROL_PORT_VARIABLE} must be a port from 1 to 65535, and it holds ${text}.`,
    );
  return text;
}

/** Answer the control address of one validated port. The walk never uses another scheme or host. */
export function controlBaseUrl(port: string | undefined): string {
  return `http://127.0.0.1:${controlPort(port)}`;
}

/** Answer the default screenshot folder: `dist/client-review-walk/<UTC start time>/`. */
export function defaultShotsDirectory(now?: Date): string {
  return path.join(
    workspaceRoot(),
    'dist',
    'client-review-walk',
    runStamp(now),
  );
}

/** Read and validate the five variables of one walk. */
export function readEnvironment(
  source?: Record<string, string | undefined>,
): WalkEnvironment {
  const env = source ?? process.env;
  const keyFile = (env[KEY_FILE_VARIABLE] ?? '').trim();
  if (!keyFile)
    throw new Error(
      `${KEY_FILE_VARIABLE} is empty. Set it to the path on the "${BANNER_LINE[KEY_FILE_VARIABLE]}" line.`,
    );
  const adminEmail = (env[ADMIN_EMAIL_VARIABLE] ?? '').trim();
  if (!adminEmail)
    throw new Error(
      `${ADMIN_EMAIL_VARIABLE} is empty. Set it to the value on the "${BANNER_LINE[ADMIN_EMAIL_VARIABLE]}" line.`,
    );
  return {
    reviewUrl: reviewUrl(env[REVIEW_URL_VARIABLE]),
    controlPort: controlPort(env[CONTROL_PORT_VARIABLE]),
    keyFile,
    adminEmail,
    shots: (env[SHOTS_VARIABLE] ?? '').trim() || defaultShotsDirectory(),
  };
}

/** Read the walk environment, or stop with the name of the variable that is missing. */
export function environment(): WalkEnvironment {
  return readEnvironment(process.env);
}
