import type { NextFunction, Request, Response } from 'express';
import { INVALID_REQUEST, securityHeaders } from './security';
import { USER_ATTRIBUTE_PREVIEW_BODY_LIMIT } from './users/user-attribute-previews';

/** The one route above the 100 KB JSON default. */
const previewPath = '/api/users/attribute-previews';

/** The password reset route, as Express matches it: any letter case and one closing slash. */
const passwordResetPath = /^\/api\/users\/password-resets\/?$/i;
/** The cap of a password reset body in bytes. The edge applies the same cap. */
const PASSWORD_RESET_BODY_LIMIT = 4096;

/** The request of one body parser. `_body` tells a later parser that the body is read. */
type ParserRequest = Request & { correlationId?: string; _body?: boolean };

/** Answer an oversized preview body with the 413 of the edge, not a 503. */
function refuseLarge(
  request: Request & { correlationId?: string },
  response: Response,
): void {
  response.status(413).json({
    code: 'payload-too-large',
    message: 'The request exceeds the size limit.',
    correlationId: request.correlationId,
  });
}

/**
 * Read the preview body under its 64 MiB cap. A declared size above the cap answers before the
 * read starts, and the loop below counts the bytes of a chunked body. A refused body never
 * reaches the controller.
 */
async function readPreviewBody(
  request: ParserRequest,
  response: Response,
  next: NextFunction,
): Promise<void> {
  request._body = true;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > USER_ATTRIBUTE_PREVIEW_BODY_LIMIT) {
        refuseLarge(request, response);
        response.once('finish', () => request.destroy());
        return;
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (!request.destroyed && !response.headersSent) next(error);
    return;
  }
  const body = Buffer.concat(chunks);
  try {
    // The cap bounds the string that one parse builds, so this route parses the buffer itself.
    request.body = JSON.parse(body.toString('utf8'));
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ERR_STRING_TOO_LONG') {
      refuseLarge(request, response);
      return;
    }
    // The native parser message quotes the body, and this middleware path maps a SyntaxError to
    // the 400 answer before the filter. The filter writes no entry for a 4xx answer.
    next(error);
    return;
  }
  next();
}

/** True for a JSON body in UTF-8, the one form that a password reset takes. */
function jsonInUtf8(request: Request): boolean {
  if (!request.is('application/json')) return false;
  const type = request.headers['content-type'] ?? '';
  const charset = /;\s*charset\s*=\s*"?([^\s;"]*)/i.exec(type)?.[1];
  return charset === undefined || /^utf-?8$/i.test(charset);
}

/**
 * Read the body of one password reset under its cap (S4 design section 3.4). A parser message
 * quotes the body, so each fault answers the fixed 400 of the filter here. No error of this
 * function reaches `next`, a log line, or an answer.
 */
async function readPasswordResetBody(
  request: ParserRequest,
  response: Response,
  next: NextFunction,
): Promise<void> {
  request._body = true;
  if (Number(request.headers['content-length']) > PASSWORD_RESET_BODY_LIMIT) {
    refuseLarge(request, response);
    return;
  }
  try {
    if (!jsonInUtf8(request)) throw new Error('The body is not JSON.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > PASSWORD_RESET_BODY_LIMIT) {
        refuseLarge(request, response);
        return;
      }
      chunks.push(chunk as Buffer);
    }
    request.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // A transfer that ended early leaves nobody to answer.
    if (request.destroyed && !request.complete) return;
    const [code, message] = INVALID_REQUEST;
    response
      .status(400)
      .json({ code, message, correlationId: request.correlationId });
    return;
  }
  next();
}

/**
 * Parse the value preview POST and the password reset POST under their own caps, and leave every
 * other route to the Nest default. A declared size above the cap answers before the read starts,
 * so the API never buffers a body above the cap.
 */
export function previewBodyParser(
  request: ParserRequest,
  response: Response,
  next: NextFunction,
): void {
  if (request.method === 'POST' && passwordResetPath.test(request.path)) {
    void readPasswordResetBody(request, response, next);
    return;
  }
  if (
    request.method !== 'POST' ||
    request.path !== previewPath ||
    !request.is('application/json')
  ) {
    next();
    return;
  }
  const declared = Number(request.headers['content-length']);
  if (
    Number.isFinite(declared) &&
    declared > USER_ATTRIBUTE_PREVIEW_BODY_LIMIT
  ) {
    refuseLarge(request, response);
    return;
  }
  void readPreviewBody(request, response, next);
}

/** Translate a parser oversize refusal to the 413 of the edge. */
export function previewBodyError(
  error: unknown,
  request: Request & { correlationId?: string },
  response: Response,
  next: NextFunction,
): void {
  const refused = error as { type?: string; code?: string } | null;
  if (
    (refused?.type === 'entity.too.large' ||
      refused?.code === 'ERR_STRING_TOO_LONG') &&
    !response.headersSent
  ) {
    refuseLarge(request, response);
    return;
  }
  next(error);
}

/**
 * Drop the body of each request when its response closes, whatever parser read it. A database
 * connection that opens inside a request keeps that request in memory for its own life, and a body
 * can hold a credential.
 *
 * A client can leave before its answer. The handler then still runs, and the log line of a fault
 * takes the values to redact from the body. So that body goes with the answer that nobody gets.
 */
export function dropRequestBody(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const drop = () => {
    request.body = undefined;
  };
  response.once('close', () => {
    // The part that no reader took stays in the chunk list of the stream.
    while (request.read() !== null);
    if (response.writableEnded) {
      drop();
      return;
    }
    const end = response.end;
    response.end = (...input: unknown[]) => {
      drop();
      return Reflect.apply(end, response, input);
    };
  });
  next();
}

/**
 * The middleware of each request, in its order. `main.ts` installs this one list, and a test that
 * installs it runs the same chain.
 */
export const requestMiddleware = [
  dropRequestBody,
  securityHeaders,
  previewBodyParser,
  previewBodyError,
] as const;
