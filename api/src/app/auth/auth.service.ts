import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  identitySchema,
  ASSET_ACTIONS,
  type Action,
  type AssetAction,
  type AssetCoverage,
  type ResourceScope,
  type Permission,
  type Preferences,
  type SessionResponse,
} from '@campus/application-contracts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import * as oidc from 'openid-client';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { logSwallowedError, withoutMark } from '../error-log';
import { CacheService } from '../cache/cache.service';
import { EnrollmentService } from './enrollment.service';
import { InvitationService } from './invitation.service';
import { AccessChangedException } from './access-changed.errors';
import { authorizeAction, authorizeCoverage } from './authorize-action';
import {
  accessChangedEntry,
  accessChangedSeconds,
  readSessionEntry,
  sessionSchema,
  type Session,
  type SessionEntry,
} from './session-entry';
import { retainSession } from './session-retention';

const loginSchema = z.strictObject({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  enrollmentId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  invitation: z
    .strictObject({
      id: z.uuid(),
      browserHash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
});
export const sessionCookie = '__Host-cc-session';
export const loginCookie = '__Host-cc-login';
const opaqueToken = () => randomBytes(32).toString('hex');
const key = (kind: string, token: string) =>
  `cc:auth:${kind}:${createHash('sha256').update(token).digest('hex')}`;

/** The sign-in scope. `email` supplies the verified sign-in email of the Drive token path. */
export const loginScope = 'openid profile email';

/**
 * The person's Google Workspace subject for Drive: the sign-in email, kept only when the provider
 * marks it verified. Every other claim set answers null.
 */
export function driveSubjectFromClaims(
  claims: { [claim: string]: unknown } | undefined,
): string | null {
  const email = claims?.['email'];
  return claims?.['email_verified'] === true &&
    typeof email === 'string' &&
    email.length > 0
    ? email
    : null;
}

export function equalToken(
  actual: string | undefined,
  expected: string,
): boolean {
  return (
    typeof actual === 'string' &&
    /^[a-f0-9]{64}$/.test(actual) &&
    actual.length === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

export function readCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header || header.length > 8192) return undefined;
  const matches = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  if (matches.length !== 1) return undefined;
  const value = matches[0].slice(name.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

/**
 * The coverage entries of an identity, in the catalog order of `ASSET_ACTIONS` (S1 design :206).
 * A row without the column answers undefined, so the schema default applies.
 */
function catalogOrder(entries: unknown): unknown {
  if (!Array.isArray(entries)) return entries;
  const position = (entry: unknown) => {
    const action = (entry as { action?: string } | null)?.action ?? '';
    return ASSET_ACTIONS.indexOf(action as AssetAction);
  };
  return [...entries].sort((left, right) => position(left) - position(right));
}

@Injectable()
export class AuthService {
  private discovery?: Promise<oidc.Configuration>;

  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: DatabaseService,
    private readonly cache: CacheService,
    private readonly enrollment: EnrollmentService,
    private readonly invitations: InvitationService,
  ) {}

  private provider() {
    const auth = this.configuration.auth;
    this.discovery ??= oidc
      .discovery(
        new URL(auth.issuer),
        auth.clientId,
        this.configuration
          .secret(auth.clientSecretRef)
          .toString('utf8')
          .replace(/\r?\n$/, ''),
        undefined,
        { timeout: 5 },
      )
      .catch((error: unknown) => {
        this.discovery = undefined;
        throw error;
      });
    return this.discovery;
  }

  async start(
    correlationId: string,
    enrollmentId?: string,
    invitation?: { id: string; browserHash: string },
  ) {
    const provider = await this.provider();
    const login = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
      ...(enrollmentId ? { enrollmentId } : {}),
      ...(invitation ? { invitation } : {}),
    };
    const token = opaqueToken();
    const url = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: `${this.configuration.auth.publicOrigin}/api/auth/callback`,
      scope: loginScope,
      response_type: 'code',
      state: login.state,
      nonce: login.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(login.verifier),
      code_challenge_method: 'S256',
      ...(enrollmentId || invitation ? { prompt: 'select_account' } : {}),
    });
    await this.database.audit('login-started', correlationId);
    await this.cache.set(key('login', token), JSON.stringify(login), 300);
    return { token, url: url.href };
  }

  async callback(
    originalUrl: string,
    cookie: string | undefined,
    correlationId: string,
  ) {
    const token = readCookie(cookie, loginCookie);
    if (!token) throw new UnauthorizedException('The sign-in request expired.');
    const raw = await this.cache.consume(key('login', token));
    if (!raw) throw new UnauthorizedException('The sign-in request expired.');
    const login = loginSchema.parse(JSON.parse(raw));
    const current = new URL(originalUrl, this.configuration.auth.publicOrigin);
    if (
      current.origin !== this.configuration.auth.publicOrigin ||
      current.pathname !== '/api/auth/callback'
    )
      throw new UnauthorizedException();
    const tokens = await oidc
      .authorizationCodeGrant(await this.provider(), current, {
        expectedState: login.state,
        expectedNonce: login.nonce,
        pkceCodeVerifier: login.verifier,
        idTokenExpected: true,
      })
      .catch(async (error: unknown) => {
        if (login.enrollmentId)
          await this.enrollment
            .failed(login.enrollmentId)
            .catch((failure: unknown) =>
              logSwallowedError('AuthService', failure, correlationId),
            );
        throw error;
      });
    const claims = tokens.claims();
    if (!claims?.sub) throw new UnauthorizedException();
    if (login.invitation) {
      await this.invitations.verified(
        login.invitation.id,
        login.invitation.browserHash,
        claims.sub,
        claims['name'],
        correlationId,
      );
      return { invitation: true as const };
    }
    if (login.enrollmentId) {
      await this.enrollment.verified(
        login.enrollmentId,
        claims.sub,
        claims['name'],
      );
      return { enrollment: true as const };
    }
    const result = await this.database.connection.query(
      'SELECT id,permission_version FROM cc.application_principals WHERE issuer=$1 AND subject=$2 AND enabled',
      [this.configuration.auth.issuer, claims.sub],
    );
    if (!result.rowCount) {
      throw new ForbiddenException(
        'This identity does not have application access.',
      );
    }
    const principal = result.rows[0];
    const session = sessionSchema.parse({
      principalId: principal.id,
      permissionVersion: principal.permission_version,
      expiresAt:
        Date.now() + this.configuration.auth.sessionLifetimeSeconds * 1000,
      csrfToken: opaqueToken(),
      driveSubject: driveSubjectFromClaims(claims),
    });
    const sessionToken = opaqueToken();
    await this.database.audit(
      'login-succeeded',
      correlationId,
      session.principalId,
    );
    await this.cache.set(
      key('session', sessionToken),
      JSON.stringify(session),
      Math.min(
        this.configuration.auth.sessionIdleSeconds,
        this.configuration.auth.sessionLifetimeSeconds,
      ),
    );
    return {
      token: sessionToken,
      seconds: this.configuration.auth.sessionLifetimeSeconds,
    };
  }

  /**
   * Check the session cookie, the absolute expiry, the permission version, and the permission.
   * A request slides the idle timeout. `slide: false` only confirms the session, for the event stream recheck.
   */
  async authenticate(
    cookie: string | undefined,
    permission: Permission,
    correlationId: string,
    options: { slide: boolean } = { slide: true },
  ): Promise<SessionResponse> {
    const token = readCookie(cookie, sessionCookie);
    if (!token) throw new UnauthorizedException('Sign in to continue.');
    const raw = await this.cache.get(key('session', token));
    if (!raw)
      throw new UnauthorizedException('Your session expired. Sign in again.');
    const entry = readSessionEntry(raw);
    if (entry.kind === 'access-changed') {
      await this.database.audit(
        'access-denied',
        correlationId,
        entry.principalId,
        'permission-version',
      );
      throw new AccessChangedException();
    }
    const session = entry.session;
    if (session.expiresAt <= Date.now()) {
      await this.cache.remove(key('session', token));
      await this.database.audit(
        'session-expired',
        correlationId,
        session.principalId,
      );
      throw new UnauthorizedException('Your session expired. Sign in again.');
    }
    const result = await withoutMark(() =>
      this.database.connection.query(
        this.configuration.deployment?.phase === 3
          ? `SELECT p.*, COALESCE((SELECT jsonb_agg(jsonb_build_object('action',g.action,'scope',g.scope) ORDER BY g.action,g.scope)
            FROM cc.application_grants g WHERE g.principal_id=p.id),'[]'::jsonb) AS grants,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('action',c.action,'coverage',c.coverage))
              FROM (SELECT a.action,cc.asset_coverage(p.id,p.permission_version,a.action) AS coverage
                FROM cc.asset_actions a) c WHERE c.coverage IS NOT NULL),'[]'::jsonb) AS asset_coverage
           FROM cc.application_principals p WHERE p.id=$1 AND p.enabled`
          : 'SELECT * FROM cc.application_principals WHERE id=$1 AND enabled',
        [session.principalId],
      ),
    );
    const principal = result.rows[0];
    if (!principal) {
      // Keep the reason readable by every request with this cookie until the entry expires.
      await this.cache.swap(
        key('session', token),
        raw,
        accessChangedEntry(session.principalId),
        accessChangedSeconds,
      );
      await this.database.audit(
        'access-denied',
        correlationId,
        session.principalId,
        'permission-version',
      );
      throw new AccessChangedException();
    }
    // An enabled person at another version continues on the new access (Q1, S1 design 3.9). The
    // entry keeps every other key, and `replace` keeps the remaining TTL, so a ping with
    // `slide: false` extends nothing. A continuation writes no audit row.
    if (principal.permission_version !== session.permissionVersion)
      await this.continueSession(
        token,
        raw,
        session,
        principal.permission_version,
        correlationId,
      );
    const identity = identitySchema.parse({
      id: principal.id,
      displayName: principal.display_name,
      permissions: principal.permissions,
      permissionVersion: principal.permission_version,
      grants: principal.grants ?? [],
      assetCoverage: catalogOrder(principal.asset_coverage),
      scopeRevision: principal.scope_revision,
      preferences: principal.preferences,
    });
    if (!identity.permissions.includes(permission)) {
      await this.database.audit(
        'access-denied',
        correlationId,
        identity.id,
        permission,
      );
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    }
    const retained = await retainSession(this.cache, key('session', token), {
      slide: options.slide,
      idleSeconds: this.configuration.auth.sessionIdleSeconds,
      expiresAt: session.expiresAt,
    });
    if (!retained)
      throw new UnauthorizedException('Your session expired. Sign in again.');
    return {
      identity,
      csrfToken: session.csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  }

  /**
   * Keep the session of an enabled person whose permission version moved (Q1, S1 design 3.9).
   * The cache write follows the principal read, which sets no mark. A `replace` that finds
   * another value reads the entry once: the same principal at the new version continues, and an
   * `access-changed` entry keeps the base path. Every other value ends the session.
   */
  private async continueSession(
    token: string,
    raw: string,
    session: Session,
    permissionVersion: number,
    correlationId: string,
  ) {
    const entry = JSON.stringify({ ...session, permissionVersion });
    if (await this.cache.replace(key('session', token), raw, entry)) return;
    const current = await this.cache.get(key('session', token));
    if (!current)
      throw new UnauthorizedException('Your session expired. Sign in again.');
    let stored: SessionEntry;
    try {
      stored = readSessionEntry(current);
    } catch {
      // A value this server cannot read ends the session. Every other value answers the same
      // refusal, so a malformed entry never reaches the exception filter.
      throw new UnauthorizedException('Your session expired. Sign in again.');
    }
    if (stored.kind === 'access-changed') {
      await this.database.audit(
        'access-denied',
        correlationId,
        stored.principalId,
        'permission-version',
      );
      throw new AccessChangedException();
    }
    if (
      stored.session.principalId !== session.principalId ||
      stored.session.permissionVersion !== permissionVersion
    )
      throw new UnauthorizedException('Your session expired. Sign in again.');
  }

  /**
   * The verified sign-in email of the session. The Drive token path reads the subject from here,
   * never from a request. A missing, expired, or revoked session answers null.
   */
  async driveSubject(cookie: string | undefined): Promise<string | null> {
    const token = readCookie(cookie, sessionCookie);
    if (!token) return null;
    const raw = await this.cache.get(key('session', token));
    if (!raw) return null;
    const entry = readSessionEntry(raw);
    if (entry.kind === 'access-changed') return null;
    return entry.session.expiresAt > Date.now()
      ? entry.session.driveSubject
      : null;
  }

  async recordDeniedLogin(correlationId: string) {
    await this.database.audit('login-denied', correlationId);
  }

  async authorize(
    session: SessionResponse,
    action: Action,
    resource: ResourceScope,
    correlationId: string,
  ) {
    await authorizeAction(
      {
        phase: this.configuration.deployment?.phase,
        audit: (event, id, actorId, detail) =>
          this.database.audit(event, id, actorId, detail),
      },
      session,
      action,
      resource,
      correlationId,
    );
  }

  /**
   * The coverage of one asset action for the session (S1 design :140, :146). It reads only
   * `assetCoverage`, never the direct grants, and it writes one denial row before its 403.
   */
  async authorizeCoverage(
    session: SessionResponse,
    action: AssetAction,
    correlationId: string,
  ): Promise<AssetCoverage> {
    return authorizeCoverage(
      {
        phase: this.configuration.deployment?.phase,
        audit: (event, id, actorId, detail) =>
          this.database.audit(event, id, actorId, detail),
      },
      session,
      action,
      correlationId,
    );
  }

  async recordDeniedRequest(correlationId: string, actorId: string) {
    await this.database.audit(
      'access-denied',
      correlationId,
      actorId,
      'browser-security',
    );
  }

  async logout(
    cookie: string | undefined,
    session: SessionResponse,
    correlationId: string,
  ) {
    const token = readCookie(cookie, sessionCookie);
    if (token) await this.cache.remove(key('session', token));
    await this.database.audit('logout', correlationId, session.identity.id);
  }

  async preferences(
    session: SessionResponse,
    preferences: Preferences,
    correlationId: string,
  ) {
    try {
      // The one S1 caller of the replayable transaction (S1 design 3.9): the callback uses only
      // its client, and the zero-row UPDATE rolls back before any audit row. The outer `catch`
      // keeps the `access-denied` row, which sets no mark.
      await this.database.transaction(
        async (client) => {
          const changed = await client.query(
            'UPDATE cc.application_principals SET preferences=$1 WHERE id=$2 AND enabled AND permission_version=$3 RETURNING id',
            [
              preferences,
              session.identity.id,
              session.identity.permissionVersion,
            ],
          );
          if (changed.rowCount !== 1) throw new AccessChangedException();
          await this.database.audit(
            'preferences-changed',
            correlationId,
            session.identity.id,
            undefined,
            client,
          );
        },
        { replayable: true },
      );
    } catch (error) {
      if (error instanceof AccessChangedException) {
        await this.database.audit(
          'access-denied',
          correlationId,
          session.identity.id,
          'permission-version',
        );
      }
      throw error;
    }
    return preferences;
  }
}
