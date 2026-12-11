/**
 * The guarded OrgUnit writes of the local mock (S1-V2 Scope item 1).
 *
 * The walk changes the mock hierarchy through the Directory API that the mock serves, never
 * through a Google host. Each call mints a token through the mock control route, dials
 * `admin.googleapis.com` at the published mock port with `lookup` pinned to `127.0.0.1`, and
 * verifies TLS against the mock CA alone. The index flush of each write follows `restoreEntity`
 * in `mock-control.ts`.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax that type stripping
 * cannot remove, so the Node unit tests load it by type stripping. The relative import names the
 * `.ts` file, because Node resolves a type-stripped module by its exact path.
 */
import { existsSync, readFileSync } from 'node:fs';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import {
  ADMIN_EMAIL_VARIABLE,
  BANNER_LINE,
  CA_FILE_VARIABLE,
  CONTROL_PORT_VARIABLE,
  GOOGLE_PORT_VARIABLE,
  controlBaseUrl,
} from './env.ts';

/** The OrgUnit write scope of the mock (`admin-sdk-mock` auth scopes). */
export const ORG_UNIT_WRITE_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.orgunit';

/** The host of every Google call. The mock routes it through its network alias. */
export const GOOGLE_HOST = 'admin.googleapis.com';

/** One answer of a directory call: the status and the parsed body or text. */
export interface DirectoryAnswer {
  status: number;
  body: unknown;
}

/**
 * The error of a write whose Google call answered but whose index flush failed.
 *
 * A 2xx Google answer means the write reached the mock. The caller must restore the entity
 * even though this call threw, so `written` carries that fact to the cleanup block.
 */
export class DirectoryWriteError extends Error {
  /** The status of the Google answer. */
  readonly status: number;
  /** True when the Google answer is 2xx, so the write reached the mock. */
  readonly written: boolean;

  constructor(message: string, status: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DirectoryWriteError';
    this.status = status;
    this.written = status >= 200 && status < 300;
  }
}

/** The values that one write needs, read from the start banner. */
export interface DirectorySettings {
  controlUrl: string;
  googlePort: string;
  caFile: string;
  ca: string;
  adminEmail: string;
}

/** The optional inputs of one call. A test passes a stub transport and a fixed customer. */
export interface MockDirectoryOptions {
  settings?: DirectorySettings;
  customerId?: string;
  fetchImpl?: typeof fetch;
  requestImpl?: typeof httpsRequest;
  readFile?: (file: string) => string;
}

/** Parse one port value. An empty or non-numeric port stops the caller before the network. */
function portValue(value: string | undefined, variable: string): string {
  const text = (value ?? '').trim();
  if (!text)
    throw new Error(
      `${variable} is empty. Set it to the port on the "${BANNER_LINE[variable]}" line. An empty port would send a Google call to a real host.`,
    );
  if (!/^[0-9]+$/.test(text))
    throw new Error(
      `${variable} must hold the port digits only, and it holds ${text}. Copy the value from the "${BANNER_LINE[variable]}" line.`,
    );
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(
      `${variable} must be a port from 1 to 65535, and it holds ${text}.`,
    );
  return text;
}

/**
 * Read both mock variables first, then the control port and the delegated administrator.
 *
 * The guard runs before any network call: an empty or non-numeric Google port, or a missing CA
 * file, throws here. `controlBaseUrl` runs the control port guard of `env.ts` on the same pass.
 */
export function directorySettings(
  source: Record<string, string | undefined> = process.env,
  readFile: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): DirectorySettings {
  const googlePort = portValue(
    source[GOOGLE_PORT_VARIABLE],
    GOOGLE_PORT_VARIABLE,
  );
  const caFile = (source[CA_FILE_VARIABLE] ?? '').trim();
  if (!caFile)
    throw new Error(
      `${CA_FILE_VARIABLE} is empty. Set it to the path on the "${BANNER_LINE[CA_FILE_VARIABLE]}" line.`,
    );
  if (!existsSync(caFile))
    throw new Error(
      `${CA_FILE_VARIABLE} names ${caFile}, and the file is missing. Copy the path from the "${BANNER_LINE[CA_FILE_VARIABLE]}" line.`,
    );
  const ca = readFile(caFile);
  if (!ca.trim())
    throw new Error(
      `${CA_FILE_VARIABLE} names ${caFile}, and the file is empty.`,
    );
  const adminEmail = (source[ADMIN_EMAIL_VARIABLE] ?? '').trim();
  if (!adminEmail)
    throw new Error(
      `${ADMIN_EMAIL_VARIABLE} is empty. Set it to the value on the "${BANNER_LINE[ADMIN_EMAIL_VARIABLE]}" line.`,
    );
  return {
    controlUrl: controlBaseUrl(source[CONTROL_PORT_VARIABLE]),
    googlePort,
    caFile,
    ca,
    adminEmail,
  };
}

/** Send one control call and answer its status and parsed body. */
async function controlCall(
  settings: DirectorySettings,
  fetchImpl: typeof fetch,
  pathName: string,
  init?: { method?: string; body?: unknown },
): Promise<DirectoryAnswer> {
  const response = await fetchImpl(`${settings.controlUrl}${pathName}`, {
    method: init?.method ?? 'GET',
    ...(init?.body === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(init.body),
        }),
  });
  const text = (await response.text()).trim();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

/** Answer the one customer of the mock, from the control API and never from a file. */
async function readCustomerId(
  settings: DirectorySettings,
  fetchImpl: typeof fetch,
): Promise<string> {
  const answer = await controlCall(settings, fetchImpl, '/domains');
  if (answer.status !== 200)
    throw new Error(
      `The mock control API answered ${answer.status} for GET /domains.`,
    );
  const domains = answer.body;
  const record = Array.isArray(domains)
    ? (domains[0] as { customerId?: string } | undefined)
    : undefined;
  if (!record?.customerId)
    throw new Error(
      'The mock control API answered no customer ID. Start a fresh review stack.',
    );
  return record.customerId;
}

/** Mint a Directory token of the delegated administrator with the OrgUnit write scope. */
async function mintToken(
  settings: DirectorySettings,
  customerId: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const answer = await controlCall(
    settings,
    fetchImpl,
    `/domains/${encodeURIComponent(customerId)}/tokens`,
    {
      method: 'POST',
      body: { subject: settings.adminEmail, scopes: [ORG_UNIT_WRITE_SCOPE] },
    },
  );
  const token = (answer.body as { access_token?: string } | null)?.access_token;
  if (answer.status !== 200 || !token)
    throw new Error(
      `The mock token route answered ${answer.status}. The OrgUnit write needs a token of the delegated administrator.`,
    );
  return token;
}

/**
 * The `lookup` of every Google call: the name resolves to loopback, so no call leaves this host.
 * The `servername` and `Host` header keep the Google name for TLS and routing.
 */
function pinToLoopback(
  _name: string,
  _options: unknown,
  done: (
    error: NodeJS.ErrnoException | null,
    addresses: { address: string; family: number }[],
  ) => void,
): void {
  done(null, [{ address: '127.0.0.1', family: 4 }]);
}

/** Send one Google call through the default transport, with the CA of the mock alone. */
function googleCall(
  settings: DirectorySettings,
  requestImpl: typeof httpsRequest,
  call: { path: string; method: string; token: string; body?: unknown },
): Promise<DirectoryAnswer> {
  const payload =
    call.body === undefined ? undefined : JSON.stringify(call.body);
  return new Promise((resolve, reject) => {
    const options = {
      host: GOOGLE_HOST,
      port: Number(settings.googlePort),
      path: call.path,
      method: call.method,
      ca: settings.ca,
      servername: GOOGLE_HOST,
      // The runner exports NODE_TLS_REJECT_UNAUTHORIZED=0 to its child. An explicit
      // true keeps certificate verification on, so only the mock CA is trusted.
      rejectUnauthorized: true,
      lookup: pinToLoopback,
      headers: {
        host: GOOGLE_HOST,
        authorization: `Bearer ${call.token}`,
        ...(payload === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }),
      },
      timeout: 20_000,
    } as RequestOptions;
    const request = requestImpl(options, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on('error', reject);
    request.on('timeout', () =>
      request.destroy(new Error('The mock Google request timed out.')),
    );
    request.end(payload);
  });
}

/** Flush the mock search index after a write, as `restoreEntity` does. */
async function flushIndex(
  settings: DirectorySettings,
  customerId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const answer = await controlCall(
    settings,
    fetchImpl,
    `/domains/${encodeURIComponent(customerId)}/index/flush`,
    { method: 'POST' },
  );
  if (answer.status !== 200)
    throw new Error(
      `The mock answered ${answer.status} for POST index/flush, and 200 is required.`,
    );
}

/** One guarded write: the token, the Google call, and the index flush. */
async function directoryWrite(
  options: MockDirectoryOptions,
  method: string,
  path: (customerId: string) => string,
  body?: unknown,
): Promise<DirectoryAnswer> {
  // The guard runs first: a missing port or CA stops the write before any network use.
  const settings = options.settings ?? directorySettings();
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestImpl = options.requestImpl ?? httpsRequest;
  const customerId =
    options.customerId ?? (await readCustomerId(settings, fetchImpl));
  const token = await mintToken(settings, customerId, fetchImpl);
  const answer = await googleCall(settings, requestImpl, {
    path: path(customerId),
    method,
    token,
    body,
  });
  try {
    await flushIndex(settings, customerId, fetchImpl);
  } catch (error) {
    throw new DirectoryWriteError(
      error instanceof Error ? error.message : String(error),
      answer.status,
      error,
    );
  }
  return answer;
}

/** The organization-unit collection path of one customer. */
function orgUnitsPath(customerId: string): string {
  return `/admin/directory/v1/customer/${encodeURIComponent(customerId)}/orgunits`;
}

/** Insert one OrgUnit under a parent path. The mock answers 200 with the unit. */
export async function insertOrgUnit(
  name: string,
  parentPath: string,
  options: MockDirectoryOptions = {},
): Promise<DirectoryAnswer> {
  return directoryWrite(options, 'POST', orgUnitsPath, {
    name,
    parentOrgUnitPath: parentPath,
  });
}

/** Rename one OrgUnit. A rename rewrites every device and user path below it. */
export async function renameOrgUnit(
  path: string,
  name: string,
  options: MockDirectoryOptions = {},
): Promise<DirectoryAnswer> {
  return directoryWrite(
    options,
    'PATCH',
    (customerId) => `${orgUnitsPath(customerId)}/${encodeURIComponent(path)}`,
    { name },
  );
}

/** Delete one empty OrgUnit. The mock answers 204. */
export async function deleteOrgUnit(
  path: string,
  options: MockDirectoryOptions = {},
): Promise<DirectoryAnswer> {
  return directoryWrite(
    options,
    'DELETE',
    (customerId) => `${orgUnitsPath(customerId)}/${encodeURIComponent(path)}`,
  );
}
