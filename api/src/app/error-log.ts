import { Logger } from '@nestjs/common';

/**
 * The fields of one error log entry. A PostgreSQL `detail`, `where`, or `parameters` field never
 * becomes a logged field, because it carries tenant values.
 */
export interface LoggedError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

/**
 * Read the loggable fields of a thrown value. Only these fields leave the process: the message
 * stays, so a thrown value never contributes a body, a header, a cookie, or a query value.
 */
export function loggedError(error: unknown): LoggedError {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  return {
    name:
      typeof value.name === 'string'
        ? value.name
        : error instanceof Error
          ? error.name
          : 'Error',
    message:
      typeof value.message === 'string'
        ? value.message
        : typeof error === 'string'
          ? error
          : 'Non-error value thrown.',
    ...(typeof value.code === 'string' ? { code: value.code } : {}),
    ...(typeof value.stack === 'string' ? { stack: value.stack } : {}),
  };
}

/** One warning for a rejected promise whose caller does not report the failure. */
export function logSwallowedError(
  context: string,
  error: unknown,
  correlationId?: string,
): void {
  new Logger(context).warn(
    JSON.stringify({
      ...(correlationId ? { correlationId } : {}),
      ...loggedError(error),
    }),
  );
}

/** The line that a failed API startup writes. The operator phrase stays first. */
export function startupFailure(error: unknown): string {
  return `API startup failed ${JSON.stringify(loggedError(error))}`;
}
