/**
 * The mock control API of the review stack.
 *
 * Every call passes the port guard of `env.ts` before it reaches the network. An empty port
 * sends the call to the real Google, so the guard runs first in each helper, and all helpers
 * share one `fetch` call site.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax, so the Node unit
 * tests load it by type stripping. The relative import names the `.ts` file, because Node
 * resolves a type-stripped module by its exact path.
 */
import { CONTROL_PORT_VARIABLE, controlBaseUrl } from './env.ts';

/** One fault rule of the mock: a status fault, a latency fault, or a removed entity. */
export interface FaultRule {
  kind: string;
  method?: string;
  status?: number;
  reason?: string;
  count?: number;
  entityId?: string;
  [key: string]: unknown;
}

/** The counts of one mock domain, as `GET /domains` answers them. */
export interface DomainCounts {
  devices?: number;
  users?: number;
  [key: string]: number | undefined;
}

/** What a walk needs from the mock control API: one domain and its counts. */
export interface ControlDomain {
  customerId: string;
  counts: DomainCounts;
  tier: string | null;
}

/** The connection settings of one control call. The port falls back to the environment. */
export interface ControlOptions {
  port?: string;
  /** The domain of the call. A per-domain helper takes it from `readDomain`. */
  customerId?: string;
  fetchImpl?: typeof fetch;
}

/** One control answer: its status and its parsed body or text. */
export interface ControlAnswer {
  status: number;
  body: unknown;
}

/**
 * Answer the control address of one call. This is the only place in the walk that builds a
 * control address, and it runs the port guard first.
 */
export function controlAddress(options: ControlOptions = {}): string {
  const port = options.port ?? process.env[CONTROL_PORT_VARIABLE];
  return controlBaseUrl(port);
}

/** Send one control call through the single `fetch` call site of the walk. */
async function controlFetch(
  options: ControlOptions,
  pathName: string,
  init?: { method?: string; body?: unknown },
): Promise<ControlAnswer> {
  // The guard runs before the network call, so an empty port never reaches Google.
  const base = controlAddress(options);
  const call = options.fetchImpl ?? fetch;
  const method = init?.method ?? 'GET';
  const response = await call(`${base}${pathName}`, {
    method,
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

/** Answer the domain of the run. More or fewer than one domain stops the run. */
export async function readDomain(
  options: ControlOptions = {},
): Promise<ControlDomain> {
  const answer = await controlFetch(options, '/domains');
  if (answer.status !== 200)
    throw new Error(
      `The mock control API answered ${answer.status} for GET /domains.`,
    );
  const domains = answer.body;
  if (!Array.isArray(domains) || domains.length !== 1)
    throw new Error(
      `The mock control API must answer exactly one domain, and it answered ${Array.isArray(domains) ? domains.length : 'a value that is not a list'}. Start a fresh stack with npm exec -- nx run api-e2e:client-review-mock.`,
    );
  const record = domains[0] as {
    customerId?: string;
    counts?: DomainCounts;
    spec?: { tier?: string };
  };
  if (!record.customerId)
    throw new Error(
      'The mock control API answered a domain without a customer ID.',
    );
  return {
    customerId: record.customerId,
    counts: record.counts ?? {},
    tier: record.spec?.tier ?? null,
  };
}

/** Answer the health of the mock, so the runner can refuse a stack that is not up. */
export async function readHealth(
  options: ControlOptions = {},
): Promise<{ status: string; domains: number }> {
  const answer = await controlFetch(options, '/health');
  if (answer.status !== 200)
    throw new Error(
      `The mock control API answered ${answer.status} for GET /health.`,
    );
  const body = answer.body as { status?: string; domains?: number };
  return { status: body.status ?? '', domains: body.domains ?? 0 };
}

/** Answer the mock version and the tier, or nulls when the control API does not answer them. */
export async function readBackend(
  options: ControlOptions = {},
): Promise<{ version: string | null; tier: string | null }> {
  // The guard runs outside the optional-metadata catches, so a missing port stops the call
  // before any network use. A caught guard error would report null metadata instead.
  controlAddress(options);
  let version: string | null = null;
  let tier: string | null = null;
  try {
    const answer = await controlFetch(options, '/info');
    if (answer.status === 200)
      version = (answer.body as { version?: string }).version ?? null;
  } catch {
    version = null;
  }
  try {
    tier = (await readDomain(options)).tier;
  } catch {
    tier = null;
  }
  return { version, tier };
}

/** Answer the fault list of the domain. An empty list is the clean state of a walk. */
export async function listFaults(
  options: ControlOptions = {},
): Promise<FaultRule[]> {
  const customerId = await domainOf(options);
  const answer = await controlFetch(
    { ...options, customerId },
    `/domains/${encodeURIComponent(customerId)}/faults`,
  );
  if (answer.status !== 200)
    throw new Error(
      `The mock control API answered ${answer.status} for GET faults.`,
    );
  return Array.isArray(answer.body) ? (answer.body as FaultRule[]) : [];
}

/** Add one fault rule. The mock answers 201 for an accepted rule. */
export async function addFault(
  options: ControlOptions,
  rule: FaultRule,
): Promise<number> {
  const customerId = await domainOf(options);
  const answer = await controlFetch(
    { ...options, customerId },
    `/domains/${encodeURIComponent(customerId)}/faults`,
    { method: 'POST', body: rule },
  );
  if (answer.status !== 201)
    throw new Error(
      `The mock refused the fault with status ${answer.status}: ${String(answer.body)}`,
    );
  return answer.status;
}

/** Clear every fault rule. The mock answers 204 for a cleared list. */
export async function clearFaults(
  options: ControlOptions = {},
): Promise<number> {
  const customerId = await domainOf(options);
  const answer = await controlFetch(
    { ...options, customerId },
    `/domains/${encodeURIComponent(customerId)}/faults`,
    { method: 'DELETE' },
  );
  if (answer.status !== 204)
    throw new Error(
      `The mock answered ${answer.status} for DELETE faults, and 204 is required.`,
    );
  return answer.status;
}

/** Hide one entity from the mock's list reads. */
export async function removeEntity(
  options: ControlOptions,
  entityId: string,
): Promise<number> {
  return addFault(options, { kind: 'remove-entity', entityId });
}

/**
 * Restore a removed entity: clear the rules, then settle the search index.
 *
 * The mock hides a written entity from list reads until its index catches up, so the walk
 * flushes the index before the next Refresh.
 */
export async function restoreEntity(
  options: ControlOptions = {},
): Promise<number> {
  await clearFaults(options);
  const customerId = await domainOf(options);
  const answer = await controlFetch(
    { ...options, customerId },
    `/domains/${encodeURIComponent(customerId)}/index/flush`,
    { method: 'POST' },
  );
  if (answer.status !== 200)
    throw new Error(
      `The mock answered ${answer.status} for POST index/flush, and 200 is required.`,
    );
  return answer.status;
}

/** Answer the customer ID of the run, from the control API and never from a file. */
async function domainOf(options: ControlOptions): Promise<string> {
  if (options.customerId) return options.customerId;
  return (await readDomain(options)).customerId;
}
