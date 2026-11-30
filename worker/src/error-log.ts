/**
 * One warning for a rejected promise that the caller does not report. The line holds the error
 * name, message, PostgreSQL code, and stack only. A PostgreSQL `detail`, `where`, or `parameters`
 * field never becomes a field, because it carries tenant values.
 */
export function warnSwallowedError(
  context: string,
  error: unknown,
  correlationId?: string,
): void {
  const value =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  console.warn(
    JSON.stringify({
      context,
      ...(correlationId ? { correlationId } : {}),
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
    }),
  );
}
