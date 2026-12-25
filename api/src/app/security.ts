import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { SessionResponse } from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AccessChangedException } from './auth/access-changed.errors';
import { EnrollmentBrowserBoundException } from './auth/enrollment.errors';
import type { DatabaseService } from './database/database.service';
import {
  loggedError,
  requestMarked,
  requestProtection,
  runWithRequest,
} from './error-log';

/** The permission version of one principal, read once on a refusing request (S1 design EC19). */
export interface PrincipalVersions {
  current(principalId: string): Promise<number | null>;
}

/**
 * The version reader of the filter. It sends one statement and changes nothing, so a repeat of the
 * refused request is safe. A missing or disabled principal answers null.
 */
export function principalVersions(
  database: DatabaseService,
): PrincipalVersions {
  return {
    async current(principalId: string) {
      const result = await database.connection.query(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1 AND enabled',
        [principalId],
      );
      const version = result.rows[0]?.['permission_version'];
      return version === undefined || version === null ? null : Number(version);
    },
  };
}

/** A request of the filter, with the session that the guard set before its own checks. */
type FilterRequest = Request & {
  correlationId: string;
  session?: SessionResponse;
};

export function securityHeaders(
  request: Request & { correlationId?: string },
  response: Response,
  next: NextFunction,
) {
  request.correlationId = randomUUID();
  response.setHeader('x-correlation-id', request.correlationId);
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader(
    'content-security-policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  );
  // The scope reads the parsed body at the moment a warning writes, not the body of this
  // first middleware, which runs before the parser.
  runWithRequest(request, next);
}

/** The fixed code and message of a 400 answer. The password reset parser answers the same two. */
export const INVALID_REQUEST: [code: string, message: string] = [
  'invalid-request',
  'The request is invalid. Check the values and retry.',
];

@Catch()
export class ApplicationExceptionFilter implements ExceptionFilter {
  /**
   * `versions` reads the current permission version of one principal. A harness that builds the
   * filter without it keeps the base answers of every refusal.
   */
  constructor(
    private readonly logger: Pick<Logger, 'error' | 'warn'> = new Logger(
      'ApplicationExceptionFilter',
    ),
    private readonly versions: PrincipalVersions | null = null,
  ) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const request = host.switchToHttp().getRequest<FilterRequest>();
    const response = host.switchToHttp().getResponse<Response>();
    if (this.replay(exception, request, response)) return;
    this.answer(exception, request, response);
  }

  /**
   * Answer 409 `access-reloaded` for a request that lost its access mid-flight (S1 design 3.9,
   * EC19). Eligibility runs first, in this order, and each failed test keeps the base answer
   * without a read:
   *
   * 1. The exception is a 403 or an `AccessChangedException`.
   * 2. The guard set the session before its browser header check.
   * 3. The request holds no commit mark.
   * 4. A version reader is registered.
   */
  private replay(
    exception: unknown,
    request: FilterRequest,
    response: Response,
  ): boolean {
    const versions = this.versions;
    if (!versions) return false;
    if (
      !(exception instanceof AccessChangedException) &&
      !(exception instanceof HttpException && exception.getStatus() === 403)
    )
      return false;
    const session = request.session;
    if (!session) return false;
    if (requestMarked()) return false;
    void this.answerReplay(
      exception,
      request,
      response,
      session,
      versions,
    ).catch(() => undefined);
    return true;
  }

  /**
   * One read decides the 409. A null answer, the session version, or a failed read keeps the base
   * answer. The filter writes no audit row and no log line for the 409.
   */
  private async answerReplay(
    exception: unknown,
    request: FilterRequest,
    response: Response,
    session: SessionResponse,
    versions: PrincipalVersions,
  ) {
    let current: number | null;
    try {
      current = await versions.current(session.identity.id);
    } catch {
      current = null;
    }
    if (current !== null && current !== session.identity.permissionVersion) {
      response.status(409).json({ reason: 'access-reloaded' });
      return;
    }
    this.answer(exception, request, response);
  }

  /** The answer of one exception before S1-B10, unchanged for every refusal it keeps. */
  private answer(
    exception: unknown,
    request: FilterRequest,
    response: Response,
  ) {
    if (exception instanceof AccessChangedException) {
      response.status(401).json({
        code: 'access-changed',
        message: 'Application access changed. Sign in again.',
        correlationId: request.correlationId,
      });
      return;
    }
    if (
      !/^\/api\/(?:auth|diagnostics|application)(?:\/|$)/.test(request.path) &&
      exception instanceof HttpException
    ) {
      const status = exception.getStatus();
      this.writeLog(exception, request, status);
      response.status(status).json(exception.getResponse());
      return;
    }
    const status =
      exception instanceof ZodError
        ? 400
        : exception instanceof HttpException
          ? exception.getStatus()
          : 503;
    this.writeLog(exception, request, status);
    const errors: Record<number, [string, string]> = {
      400: INVALID_REQUEST,
      401: ['unauthenticated', 'Sign in to continue.'],
      403: [
        'forbidden',
        'This request requires additional permission or valid browser security checks.',
      ],
      404: ['not-found', 'This route is unavailable.'],
      409: [
        'conflict',
        'The record changed. Refresh and review its current state.',
      ],
      429: ['busy', 'A check is already running. Wait before another request.'],
    };
    const [code, message] =
      exception instanceof EnrollmentBrowserBoundException
        ? [
            'enrollment-browser-bound',
            'This pairing code has already started browser sign-in. Resume the installer for a new code.',
          ]
        : (errors[status] ?? [
            'unavailable',
            'The service is unavailable. Retry or contact the installation operator.',
          ]);
    response
      .status(status)
      .json({ code, message, correlationId: request.correlationId });
  }

  /**
   * One log entry for an unexpected failure. A 4xx answer that the filter maps on purpose writes
   * none. The entry holds no request body, header, cookie, query string, or token, and no
   * PostgreSQL detail, where, or parameters field.
   */
  private writeLog(
    exception: unknown,
    request: Request & { correlationId?: string },
    status: number,
  ) {
    if (
      status < 500 &&
      (exception instanceof HttpException || exception instanceof ZodError)
    )
      return;
    this.logger.error(
      JSON.stringify({
        correlationId: request.correlationId ?? null,
        method: request.method,
        path: request.path,
        status,
        ...loggedError(exception, requestProtection(request)),
      }),
    );
  }
}
