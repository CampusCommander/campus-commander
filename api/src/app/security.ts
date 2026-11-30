import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AccessChangedException } from './auth/access-changed.errors';
import { EnrollmentBrowserBoundException } from './auth/enrollment.errors';
import { loggedError, requestProtection, runWithRequest } from './error-log';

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

@Catch()
export class ApplicationExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly logger: Pick<Logger, 'error' | 'warn'> = new Logger(
      'ApplicationExceptionFilter',
    ),
  ) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const request = host
      .switchToHttp()
      .getRequest<Request & { correlationId: string }>();
    const response = host.switchToHttp().getResponse<Response>();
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
      400: [
        'invalid-request',
        'The request is invalid. Check the values and retry.',
      ],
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
