import { JWT, OAuth2Client } from 'google-auth-library';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  GOOGLE_CUSTOMER_SCOPES,
  GOOGLE_CAPABILITIES,
  googleHealthCheckSchema,
  type GoogleCapabilityResult,
  type GoogleHealthCapability,
  googleCustomerIdSchema,
  googleDomainNameSchema,
  googleObservationSchema,
  type GoogleFailure,
  type GoogleObservation,
  schoolReferenceObservationSchema,
  resolveSchoolScope,
  type SchoolReferenceObservation,
} from '@campus/application-contracts';
import {
  accessTokenSchema,
  type DelegatedCredential,
  type GoogleAccessToken,
} from './credential';

export const GOOGLE_CONNECTION_SCOPES = GOOGLE_CUSTOMER_SCOPES;
const directory = 'https://admin.googleapis.com/admin/directory/v1';
const management = 'https://chromemanagement.googleapis.com/v1';
const drive = 'https://www.googleapis.com/drive/v3';
const responseLimit = 262144;

export class GoogleConnectionError extends Error {
  readonly code: GoogleFailure;
  constructor(code: GoogleFailure) {
    super(code);
    this.name = 'GoogleConnectionError';
    this.code = code;
  }
}

const NETWORK_CODES = [
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
];
const ABORT_NAMES = ['AbortError', 'TimeoutError'];
const causeDepthLimit = 5;

/** The network-code rule is unchanged: the outer code, else the immediate cause code. */
function networkCodeSignature(error: unknown): boolean {
  const network = z
    .object({
      code: z.unknown().optional(),
      name: z.string().optional(),
      cause: z
        .object({ code: z.unknown().optional() })
        .optional()
        .catch(undefined),
    })
    .safeParse(error);
  if (!network.success) return false;
  const code = network.data.code ?? network.data.cause?.code;
  return NETWORK_CODES.includes(typeof code === 'string' ? code : '');
}

/**
 * Detect an abort or a timeout name at a bounded cause level.
 * gaxios reports an aborted request as a GaxiosError with the abort one level down.
 */
function abortSignature(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= causeDepthLimit; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    const name = (current as { name?: unknown }).name;
    if (typeof name === 'string' && ABORT_NAMES.includes(name)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function networkSignature(error: unknown): boolean {
  return networkCodeSignature(error) || abortSignature(error);
}

export function failure(
  error: unknown,
  stage: 'token' | 'read' = 'read',
): GoogleConnectionError {
  if (error instanceof GoogleConnectionError) return error;
  if (error instanceof z.ZodError)
    return new GoogleConnectionError('invalid-response');
  const parsed = z
    .object({
      response: z
        .object({ status: z.number().optional(), data: z.unknown().optional() })
        .optional(),
    })
    .safeParse(error);
  const response = parsed.success ? parsed.data.response : undefined;
  const body = z
    .object({
      error: z
        .union([
          z.string(),
          z.object({
            errors: z.array(z.object({ reason: z.string() })).optional(),
          }),
        ])
        .optional(),
    })
    .safeParse(response?.data);
  const provider = body.success ? body.data.error : undefined;
  const reason =
    typeof provider === 'string' ? provider : provider?.errors?.[0]?.reason;
  const status = response?.status;
  // Google answers an ungranted scope with 401 unauthorized_client (calibration 2026-10-09).
  if (
    reason === 'unauthorized_client' ||
    (stage === 'token' && reason === 'access_denied')
  )
    return new GoogleConnectionError('delegation-not-authorized');
  if (
    ['invalid_grant', 'invalid_client', 'deleted_client'].includes(
      reason ?? '',
    ) ||
    status === 401
  )
    return new GoogleConnectionError('credential-rejected');
  if (reason === 'accessNotConfigured')
    return new GoogleConnectionError('api-not-enabled');
  if (
    ['domainPolicy', 'access_denied', 'admin_policy_enforced'].includes(
      reason ?? '',
    )
  )
    return new GoogleConnectionError('policy-restricted');
  if (networkSignature(error))
    return new GoogleConnectionError('network-failure');
  if (reason === 'invalid_scope')
    return new GoogleConnectionError('scope-mismatch');
  if (
    status === 429 ||
    ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(
      reason ?? '',
    )
  )
    return new GoogleConnectionError('quota');
  if (status === 403) return new GoogleConnectionError('permission-denied');
  if (status && status >= 500)
    return new GoogleConnectionError('provider-unavailable');
  return new GoogleConnectionError('request-failed');
}

const customerResponse = z.object({
  id: googleCustomerIdSchema,
  customerDomain: googleDomainNameSchema,
});
const domainResponse = z.object({
  domains: z
    .array(
      z.object({
        domainName: googleDomainNameSchema,
        isPrimary: z.boolean(),
        verified: z.boolean(),
        domainAliases: z
          .array(
            z.object({
              domainAliasName: googleDomainNameSchema,
              parentDomainName: googleDomainNameSchema,
              verified: z.boolean(),
            }),
          )
          .max(1000)
          .optional(),
      }),
    )
    .min(1)
    .max(1000),
});

/** A health read asks for the smallest page that proves API access. */
const orgUnitHealthPage = z.object({
  organizationUnits: z
    .array(z.object({ orgUnitId: z.string().min(1).max(128) }))
    .max(10000)
    .optional(),
});
const deviceHealthPage = z.object({
  chromeosdevices: z
    .array(z.object({ deviceId: z.string().min(1).max(128) }))
    .max(1)
    .optional(),
});
const telemetryHealthPage = z.object({
  devices: z
    .array(z.object({ deviceId: z.string().min(1).max(128).optional() }))
    .max(1)
    .optional(),
});
/** A Drive health read asks for one file ID. An empty Drive omits the list. */
const driveHealthPage = z.object({
  files: z
    .array(z.object({ id: z.string().min(1).max(128) }))
    .max(1)
    .optional(),
});
/** A user health read asks for one user ID. An empty domain omits the list. */
const userHealthPage = z.object({
  users: z
    .array(z.object({ id: z.string().min(1).max(128) }))
    .max(1)
    .optional(),
});
/** A category health read asks for one schema ID. An empty account lists no category. */
const schemaHealthPage = z.object({
  schemas: z
    .array(z.object({ schemaId: z.string().min(1).max(200) }))
    .max(100)
    .optional(),
});
/**
 * One page of `roleAssignments.list`. A page without a role omits `items`, so the `kind` is the
 * only proof that Google answered the list. No caller reads the data of a role.
 */
export const roleAssignmentPage = z.object({
  kind: z.literal('admin#directory#roleAssignments'),
  items: z.array(z.unknown()).optional(),
  nextPageToken: z.string().min(1).max(4096).optional(),
});

function domainObservation(
  customerId: string,
  primaryDomain: string,
  domains: z.infer<typeof domainResponse>,
): GoogleObservation {
  for (const domain of domains.domains) {
    if (
      domain.domainAliases?.some(
        (alias) => alias.parentDomainName !== domain.domainName,
      )
    )
      throw new GoogleConnectionError('invalid-response');
  }
  return googleObservationSchema.parse({
    customerId,
    primaryDomain,
    domains: domains.domains.map((domain) => ({
      name: domain.domainName,
      primary: domain.isPrimary,
      verified: domain.verified,
      aliases: (domain.domainAliases ?? []).map((alias) => ({
        name: alias.domainAliasName,
        verified: alias.verified,
      })),
    })),
  });
}

/**
 * The only Google URLs the application may call, with the methods each shape admits.
 * Token exchange, customer reads, user, category, and role reads, device reads, the Drive health
 * read, and the Drive and Sheets calls of the Drive slice. The user, category, and role collection
 * shapes admit GET only, and a user item is a batch part only, so no write leaves as a
 * direct request. A caller that names no method gets the URL shape check alone.
 */
export function googleRequestAllowed(url: URL, method?: string): boolean {
  const verb = method?.toUpperCase();
  const allows = (...methods: readonly string[]) =>
    verb === undefined || methods.includes(verb);
  return (
    (url.origin === 'https://oauth2.googleapis.com' &&
      (url.pathname === '/token' || url.pathname === '/tokeninfo') &&
      allows('POST')) ||
    (url.origin === 'https://admin.googleapis.com' &&
      allows('GET') &&
      (url.pathname === '/admin/directory/v1/customers/my_customer' ||
        url.pathname === '/admin/directory/v1/users' ||
        /^\/admin\/directory\/v1\/customer\/C[A-Za-z0-9]{4,31}\/(?:domains|orgunits|devices\/chromeos|schemas|roleassignments)$/.test(
          url.pathname,
        ))) ||
    (url.origin === 'https://www.googleapis.com' &&
      ((url.pathname === '/batch/admin/directory_v1' && allows('POST')) ||
        (url.pathname === '/drive/v3/files' && allows('GET')) ||
        (/^\/drive\/v3\/files\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname) &&
          allows('GET')))) ||
    (url.origin === 'https://chromemanagement.googleapis.com' &&
      allows('GET') &&
      /^\/v1\/customers\/C[A-Za-z0-9]{4,31}\/telemetry\/devices(?:\/[A-Za-z0-9_-]{1,128})?$/.test(
        url.pathname,
      )) ||
    (url.origin === 'https://sheets.googleapis.com' &&
      ((url.pathname === '/v4/spreadsheets' && allows('POST')) ||
        (/^\/v4\/spreadsheets\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname) &&
          allows('GET')) ||
        (/^\/v4\/spreadsheets\/[A-Za-z0-9_-]{1,128}:batchUpdate$/.test(
          url.pathname,
        ) &&
          allows('POST')) ||
        (/^\/v4\/spreadsheets\/[A-Za-z0-9_-]{1,128}\/values\/(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2}){1,2048}$/.test(
          url.pathname,
        ) &&
          allows('GET', 'PUT'))))
  );
}

/** One path segment. The colon stays out, so a method suffix stays separate. */
const partSegment = '[^/?#:]+';
/** The customer pattern of `googleRequestAllowed`. */
const partCustomer = 'C[A-Za-z0-9]{4,31}';
const partDevice = `/admin/directory/v1/customer/${partCustomer}/devices/chromeos/${partSegment}`;
/** One user read. The user key stays one encoded segment, as a batch part carries it. */
const partUser = `/admin/directory/v1/users/${partSegment}`;
/** One category read. The opaque schema ID stays one percent-encoded segment (C8). */
const partSchema = `/admin/directory/v1/customer/${partCustomer}/schemas/${partSegment}`;
/** The category collection. An insert names it with POST; the reads use GET. */
const partSchemaCollection = `/admin/directory/v1/customer/${partCustomer}/schemas`;

/**
 * The part shapes a batch may carry. Each shape is one call the repository builds.
 * The batch endpoint admits any part syntax, so this list is the only check on a part.
 * A category write is one part: POST on the collection, PUT or DELETE on the item
 * (design section 4). A user write is one part: PATCH or PUT on the item (design
 * section 4, C9), or POST on its `signOut` (S4 design section 7). No PATCH shape exists for a
 * category, because no card calls `schemas.patch` (C4).
 */
const PART_PATHS: Readonly<Record<string, readonly RegExp[]>> = {
  GET: [
    new RegExp(
      `^/admin/directory/v1/customer/${partCustomer}/orgunits/[^/?#]+$`,
    ),
    new RegExp(`^${partDevice}$`),
    new RegExp(`^${partDevice}/commands/[0-9]{1,20}$`),
    new RegExp(`^${partUser}$`),
    new RegExp(`^${partSchema}$`),
  ],
  PATCH: [new RegExp(`^${partDevice}$`), new RegExp(`^${partUser}$`)],
  POST: [
    new RegExp(`^${partDevice}:issueCommand$`),
    new RegExp(
      `^/admin/directory/v1/customer/${partCustomer}/devices/chromeos:batchChangeStatus$`,
    ),
    new RegExp(`^${partSchemaCollection}$`),
    new RegExp(`^${partUser}/signOut$`),
  ],
  PUT: [new RegExp(`^${partSchema}$`), new RegExp(`^${partUser}$`)],
  DELETE: [new RegExp(`^${partSchema}$`)],
};

/** The part allowlist. `validateRequests` refuses every part this function rejects. */
export function googlePartAllowed(method: string, path: string): boolean {
  const patterns = Object.hasOwn(PART_PATHS, method)
    ? PART_PATHS[method]
    : undefined;
  return (
    patterns !== undefined && patterns.some((pattern) => pattern.test(path))
  );
}

/** Bound every SDK request, including signed token exchange and introspection. */
function boundClient(
  client: OAuth2Client,
  signal: AbortSignal,
  limit = responseLimit,
) {
  const request = client.transporter.request.bind(client.transporter);
  client.transporter.request = (options) => {
    const url = new URL(options?.url ?? '');
    const method = typeof options?.method === 'string' ? options.method : 'GET';
    const allowed = googleRequestAllowed(url, method);
    if (!allowed) throw new GoogleConnectionError('request-failed');
    return request({
      ...options,
      signal,
      timeout: 10_000,
      retry: false,
      retryConfig: { retry: 0 },
      maxRedirects: 0,
      maxContentLength: limit,
      size: limit,
    });
  };
}

/** Obtain one exact-scope token without changing the shared customer token profile. */
export async function scopedClient(
  credential: DelegatedCredential,
  scope: string,
  signal: AbortSignal,
  limit = responseLimit,
): Promise<OAuth2Client> {
  try {
    const issuer = new JWT({
      email: credential.serviceAccount.client_email,
      key: credential.serviceAccount.private_key,
      keyId: credential.serviceAccount.private_key_id,
      subject: credential.subject,
      scopes: [scope],
    });
    boundClient(issuer, signal);
    const { token } = await issuer.getAccessToken();
    if (!token) throw new GoogleConnectionError('credential-rejected');
    const info = await issuer.getTokenInfo(token);
    if (info.scopes.length !== 1 || info.scopes[0] !== scope)
      throw new GoogleConnectionError('scope-mismatch');
    if (
      !Number.isFinite(info.expiry_date) ||
      info.expiry_date <= Date.now() + 60_000 ||
      info.expiry_date > Date.now() + 3_605_000
    )
      throw new GoogleConnectionError('invalid-response');
    const client = new OAuth2Client();
    client.eagerRefreshThresholdMillis = 0;
    client.setCredentials({
      access_token: token,
      expiry_date: info.expiry_date,
    });
    boundClient(client, signal, limit);
    return client;
  } catch (error) {
    throw failure(error, 'token');
  }
}

/** Share fixed customer reads between staging, API checks, and workers. */
export class GoogleCustomerVerifier {
  async verify(credential: DelegatedCredential): Promise<GoogleObservation> {
    const signal = AbortSignal.timeout(40_000);
    return this.observe(await this.renew(credential, signal), signal);
  }

  async renew(
    credential: DelegatedCredential,
    signal: AbortSignal,
  ): Promise<GoogleAccessToken> {
    const client = new JWT({
      email: credential.serviceAccount.client_email,
      key: credential.serviceAccount.private_key,
      keyId: credential.serviceAccount.private_key_id,
      subject: credential.subject,
      scopes: [...GOOGLE_CONNECTION_SCOPES],
      eagerRefreshThresholdMillis: 60_000,
    });
    boundClient(client, signal);
    try {
      const { token } = await client.getAccessToken();
      if (!token) throw new GoogleConnectionError('credential-rejected');
      const info = await client.getTokenInfo(token);
      if (
        info.scopes.length !== GOOGLE_CONNECTION_SCOPES.length ||
        GOOGLE_CONNECTION_SCOPES.some((scope) => !info.scopes.includes(scope))
      )
        throw new GoogleConnectionError('scope-mismatch');
      const result = accessTokenSchema.parse({
        accessToken: token,
        expiresAt: info.expiry_date,
        scopeProfile: 'customer-domain-v1',
      });
      if (
        result.expiresAt <= Date.now() + 60_000 ||
        result.expiresAt > Date.now() + 3_605_000
      )
        throw new GoogleConnectionError('invalid-response');
      return result;
    } catch (error) {
      throw failure(error, 'token');
    }
  }

  /** Check only the selected enabled capabilities with separate token scope evidence. */
  async checkCapabilities(
    credential: DelegatedCredential,
    expectedCustomer: string,
    capabilities: readonly GoogleHealthCapability[],
    signal: AbortSignal,
  ): Promise<{
    results: GoogleCapabilityResult[];
    observation: GoogleObservation | null;
  }> {
    googleCustomerIdSchema.parse(expectedCustomer);
    capabilities =
      googleHealthCheckSchema.shape.capabilities.parse(capabilities);
    signal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    let observedCustomer: z.infer<typeof customerResponse> | undefined;
    let observedDomains: z.infer<typeof domainResponse> | undefined;
    const results = await Promise.all(
      capabilities.map(async (capability): Promise<GoogleCapabilityResult> => {
        const record = GOOGLE_CAPABILITIES.find(
          (record) => record.id === capability && record.enabled,
        );
        if (!record) throw new GoogleConnectionError('request-failed');
        let scopeVerified = false;
        let stage: 'token' | 'read' = 'token';
        try {
          const client = await scopedClient(credential, record.scope, signal);
          scopeVerified = true;
          stage = 'read';
          switch (capability) {
            case 'customer-identity': {
              const result = customerResponse.parse(
                (
                  await client.request({
                    url: `${directory}/customers/my_customer`,
                    method: 'GET',
                    params: { fields: 'id,customerDomain' },
                  })
                ).data,
              );
              if (result.id !== expectedCustomer)
                throw new GoogleConnectionError('wrong-customer');
              observedCustomer = result;
              break;
            }
            case 'domain-observations': {
              const result = domainResponse.parse(
                (
                  await client.request({
                    url: `${directory}/customer/${expectedCustomer}/domains`,
                    method: 'GET',
                    params: {
                      fields:
                        'domains(domainName,isPrimary,verified,domainAliases(domainAliasName,parentDomainName,verified))',
                    },
                  })
                ).data,
              );
              domainObservation(
                expectedCustomer,
                result.domains.find((domain) => domain.isPrimary)?.domainName ??
                  '',
                result,
              );
              observedDomains = result;
              break;
            }
            case 'school-ou-references':
              orgUnitHealthPage.parse(
                (
                  await client.request({
                    url: `${directory}/customer/${expectedCustomer}/orgunits`,
                    method: 'GET',
                    params: {
                      type: 'children',
                      fields: 'organizationUnits(orgUnitId)',
                    },
                  })
                ).data,
              );
              break;
            case 'device-inventory':
              deviceHealthPage.parse(
                (
                  await client.request({
                    url: `${directory}/customer/${expectedCustomer}/devices/chromeos`,
                    method: 'GET',
                    params: {
                      maxResults: 1,
                      projection: 'BASIC',
                      fields: 'chromeosdevices(deviceId)',
                    },
                  })
                ).data,
              );
              break;
            case 'device-telemetry':
              telemetryHealthPage.parse(
                (
                  await client.request({
                    url: `${management}/customers/${expectedCustomer}/telemetry/devices`,
                    method: 'GET',
                    params: { pageSize: 1, readMask: 'deviceId' },
                  })
                ).data,
              );
              break;
            // device-changes checks its delegated token only. A health check never writes.
            case 'device-changes':
              break;
            // drive-files reads one file ID as the delegated administrator. It never writes.
            case 'drive-files':
              driveHealthPage.parse(
                (
                  await client.request({
                    url: `${drive}/files`,
                    method: 'GET',
                    params: { pageSize: 1, fields: 'files(id)' },
                  })
                ).data,
              );
              break;
            // user-inventory reads one user ID with the read-only user scope.
            case 'user-inventory':
              userHealthPage.parse(
                (
                  await client.request({
                    url: `${directory}/users`,
                    method: 'GET',
                    params: {
                      customer: expectedCustomer,
                      projection: 'basic',
                      maxResults: 1,
                      fields: 'users(id)',
                    },
                  })
                ).data,
              );
              break;
            // user-schemas reads one schema ID with the read-only schema scope.
            case 'user-schemas':
              schemaHealthPage.parse(
                (
                  await client.request({
                    url: `${directory}/customer/${expectedCustomer}/schemas`,
                    method: 'GET',
                    params: { fields: 'schemas(schemaId)' },
                  })
                ).data,
              );
              break;
            // user-schema-changes checks its delegated token only. A health check
            // never writes a category (design section 4).
            case 'user-schema-changes':
              break;
            // user-changes checks its delegated token only. A health check never
            // writes a user (design section 4).
            case 'user-changes':
              break;
            // user-sign-out checks its delegated token only. A health check never
            // signs a user out (S4 design section 7).
            case 'user-sign-out':
              break;
            // user-role-read reads one role assignment with the read-only role scope.
            case 'user-role-read':
              roleAssignmentPage.parse(
                (
                  await client.request({
                    url: `${directory}/customer/${expectedCustomer}/roleassignments`,
                    method: 'GET',
                    params: { maxResults: 1 },
                  })
                ).data,
              );
              break;
          }
          return { capability, scopeVerified, failure: null };
        } catch (error) {
          return {
            capability,
            scopeVerified,
            failure: failure(error, stage).code,
          };
        }
      }),
    );
    let observation: GoogleObservation | null = null;
    if (observedCustomer && observedDomains) {
      try {
        observation = domainObservation(
          expectedCustomer,
          observedCustomer.customerDomain,
          observedDomains,
        );
      } catch {
        // A combined response that contradicts the customer identity leaves only
        // the customer/domain observation unproven. Every other capability keeps
        // the result of its own check.
        for (const result of results)
          if (
            result.capability === 'customer-identity' ||
            result.capability === 'domain-observations'
          )
            result.failure = 'invalid-response';
      }
    }
    return { results, observation };
  }

  /** Refresh optional permission references. Callers must fence credential generations before publication. */
  async readSchoolReferences(
    credential: DelegatedCredential,
    expectedCustomer: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<SchoolReferenceObservation> {
    googleCustomerIdSchema.parse(expectedCustomer);
    z.number().int().positive().parse(generation);
    signal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    try {
      const client = await scopedClient(
        credential,
        GOOGLE_CAPABILITIES.find(
          (capability) => capability.id === 'school-ou-references',
        )!.scope,
        signal,
      );
      const response = await client.request({
        url: `${directory}/customer/${expectedCustomer}/orgunits`,
        method: 'GET',
        params: {
          type: 'all_including_parent',
          fields:
            'organizationUnits(orgUnitId,name,orgUnitPath,parentOrgUnitId)',
        },
      });
      const data = z
        .object({
          organizationUnits: z
            .array(
              z.object({
                orgUnitId: z.string(),
                name: z.string(),
                orgUnitPath: z.string(),
                parentOrgUnitId: z.string().optional(),
              }),
            )
            .min(1)
            .max(10000),
        })
        .parse(response.data);
      const observedAt = new Date().toISOString();
      const observation = schoolReferenceObservationSchema.parse({
        customerId: expectedCustomer,
        generation,
        revision: randomUUID(),
        observedAt,
        verified: true,
        complete: true,
        units: data.organizationUnits.map((unit) => ({
          id: unit.orgUnitId,
          name: unit.name,
          path: unit.orgUnitPath,
          parentId: unit.parentOrgUnitId ?? null,
        })),
      });
      const root = observation.units.find((unit) => unit.parentId === null);
      if (
        !root ||
        !resolveSchoolScope({
          observation,
          customerId: expectedCustomer,
          generation,
          now: Date.parse(observedAt),
          rules: { include: [{ id: root.id, descendants: true }], exclude: [] },
        }).valid
      )
        throw new GoogleConnectionError('invalid-response');
      return observation;
    } catch (error) {
      throw failure(error);
    }
  }

  async observe(
    token: GoogleAccessToken,
    signal: AbortSignal,
  ): Promise<GoogleObservation> {
    const client = new OAuth2Client();
    // The SDK constructor ignores zero. Only the database lease permits renewal.
    client.eagerRefreshThresholdMillis = 0;
    const parsed = accessTokenSchema.parse(token);
    client.setCredentials({
      access_token: parsed.accessToken,
      expiry_date: parsed.expiresAt,
    });
    boundClient(client, signal);
    try {
      const customer = customerResponse.parse(
        (
          await client.request({
            url: `${directory}/customers/my_customer`,
            method: 'GET',
            params: { fields: 'id,customerDomain' },
          })
        ).data,
      );
      const domains = domainResponse.parse(
        (
          await client.request({
            url: `${directory}/customer/${customer.id}/domains`,
            method: 'GET',
            params: {
              fields:
                'domains(domainName,isPrimary,verified,domainAliases(domainAliasName,parentDomainName,verified))',
            },
          })
        ).data,
      );
      return domainObservation(customer.id, customer.customerDomain, domains);
    } catch (error) {
      throw failure(error);
    }
  }
}
