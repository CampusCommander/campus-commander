import { z } from 'zod';
import {
  GoogleConnectionError,
  GoogleStoreError,
  CredentialError,
} from '@campus/google-connection';
import {
  entitySyncBatchRequestSchema,
  googleCustomerIdSchema,
} from '@campus/application-contracts';
import type { GoogleWorker } from './google-connection';
import { EntityCacheError } from './entity-cache';
import { DeviceSyncError, deviceSyncRequestSchema } from './device-sync';
import { userSyncRequestSchema } from './user-sync';
import {
  deviceCommandPollRequestSchema,
  deviceUpdateBatchRequestSchema,
  deviceUpdateFinishRequestSchema,
  deviceUpdateReconcileRequestSchema,
} from './device-update';
import { DeviceExportError, deviceExportRequestSchema } from './device-export';
import { DeviceImportError, deviceImportRequestSchema } from './device-import';
import { userSchemaChangeRequestSchema } from './user-schema-change';
import { jobBatchRequestSchema } from './job-batch-runner';
import { jobBatchPollRequestSchema } from './job-batch-poll';
import { jobBatchReconcileRequestSchema } from './job-batch-reconcile';
import {
  userAttributeUpdateRequestSchema,
  userAttributeReconcileRequestSchema,
} from './user-attribute-update';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

const maximumBodyBytes = 4096;
const maximumDelayMilliseconds = 10_000;
const identifierPattern = /^[A-Za-z0-9._:-]+$/;

export interface DispatchContext {
  secret: string;
  signal: AbortSignal;
}

interface SyntheticDispatch {
  correlationId: string;
  delayMilliseconds?: number;
  executionId: string;
  marker: string;
}

export async function handleSyntheticDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/synthetic') {
    return false;
  }

  if (!authorized(request.headers.authorization, context.secret)) {
    respond(response, 401, { error: 'unauthorized' });
    request.resume();
    return true;
  }

  const contentType = request.headers['content-type']
    ?.split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') {
    respond(response, 415, { error: 'application-json-required' });
    request.resume();
    return true;
  }

  try {
    const payload = validatePayload(await readJson(request));
    console.log(
      `Synthetic dispatch accepted execution=${payload.executionId} correlation=${payload.correlationId}`,
    );
    await delay(payload.delayMilliseconds ?? 0, context.signal);
    const markerSha256 = createHash('sha256')
      .update(
        JSON.stringify({
          correlationId: payload.correlationId,
          executionId: payload.executionId,
          marker: payload.marker,
        }),
      )
      .digest('hex');

    console.log(
      `Synthetic dispatch completed execution=${payload.executionId} correlation=${payload.correlationId} checksum=${markerSha256}`,
    );
    respond(response, 200, {
      correlationId: payload.correlationId,
      executionId: payload.executionId,
      markerSha256,
      status: 'completed',
      version: 1,
    });
  } catch (error) {
    if (error instanceof DispatchError) {
      respond(response, error.statusCode, { error: error.code });
      return true;
    }
    if (!response.headersSent) {
      respond(response, 500, { error: 'dispatch-failed' });
    }
  }

  return true;
}

const googleReadSchema = z.strictObject({
  customerId: googleCustomerIdSchema,
  generation: z.number().int().positive(),
  correlationId: z.uuid(),
  executionId: z.uuid(),
});

export async function handleGoogleDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/google-customer')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const input = googleReadSchema.parse(await readJson(request));
    const { executionId, ...read } = input;
    const result = await google.read(read, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: 'completed',
      ...result,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (
      error instanceof GoogleConnectionError ||
      error instanceof GoogleStoreError ||
      error instanceof CredentialError
    )
      respond(response, 503, { error: error.code });
    else respond(response, 503, { error: 'connection-unavailable' });
  }
  return true;
}

/** Reject unauthenticated or non-JSON dispatches. Returns true when the response is complete. */
function rejected(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
): boolean {
  if (!authorized(request.headers.authorization, context.secret)) {
    respond(response, 401, { error: 'unauthorized' });
    request.resume();
    return true;
  }
  if (
    request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !==
    'application/json'
  ) {
    respond(response, 415, { error: 'application-json-required' });
    request.resume();
    return true;
  }
  return false;
}

const deviceSyncDispatchSchema = deviceSyncRequestSchema.extend({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

export async function handleDeviceSyncDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/device-sync')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = deviceSyncDispatchSchema.parse(
      await readJson(request),
    );
    const sync = await google.syncDevices(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: 'completed',
      sync,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (error instanceof DeviceSyncError)
      respond(response, 409, { error: error.code });
    else respond(response, 503, { error: 'device-sync-unavailable' });
  }
  return true;
}

const userSyncDispatchSchema = userSyncRequestSchema.extend({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

/** One full user sync. A lease rejection answers 409, as the device sync does. */
export async function handleUserSyncDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/user-sync')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = userSyncDispatchSchema.parse(
      await readJson(request),
    );
    const sync = await google.syncUsers(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: 'completed',
      sync,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (error instanceof DeviceSyncError)
      respond(response, 409, { error: error.code });
    else respond(response, 503, { error: 'user-sync-unavailable' });
  }
  return true;
}

const entitySyncDispatchSchema = entitySyncBatchRequestSchema.extend({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

const userSchemaChangeDispatchSchema = userSchemaChangeRequestSchema.extend({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

const userAttributeUpdateDispatchSchema =
  userAttributeUpdateRequestSchema.extend({
    executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  });

const userAttributeReconcileDispatchSchema =
  userAttributeReconcileRequestSchema.extend({
    executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  });

/**
 * The one call of one category job (design card K16, document B section 7.1). Every job outcome
 * answers 200, so the flow retries only a failed worker request.
 */
export async function handleUserSchemaChangeDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/user-schema-change'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = userSchemaChangeDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.changeUserSchema(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: answer.outcome === 'settled' ? 'completed' : answer.outcome,
      ...(answer.outcome === 'settled' ? {} : answer),
      ...(answer.outcome === 'settled' ? { jobStatus: answer.status } : {}),
    });
  } catch (error) {
    respondUpdateError(response, error, 'user-schema-change-unavailable');
  }
  return true;
}

/**
 * The one run of one value job (design card K24, document B section 7.2). Every job outcome answers
 * 200, so the flow retries only a failed worker request.
 */
export async function handleUserAttributeUpdateDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/user-attribute-update'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = userAttributeUpdateDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.updateUserAttributes(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'user-attribute-update-unavailable');
  }
  return true;
}

/** One read-back of one Unknown value operation (B section 7.3). */
export async function handleUserAttributeReconcileDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/user-attribute-reconcile'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } =
      userAttributeReconcileDispatchSchema.parse(await readJson(request));
    const answer = await google.reconcileUserAttributes(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'user-attribute-reconcile-unavailable');
  }
  return true;
}

export async function handleEntitySyncDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/entity-sync-batch'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = entitySyncDispatchSchema.parse(
      await readJson(request),
    );
    const result = await google.syncEntityBatch(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: result.failure === null ? 'completed' : 'failed',
      failure: result.failure,
      job: result.job,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (error instanceof DeviceSyncError)
      respond(response, 409, { error: error.code });
    else if (error instanceof EntityCacheError)
      respond(response, 503, { error: error.code });
    else respond(response, 503, { error: 'entity-sync-unavailable' });
  }
  return true;
}

const executionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const deviceUpdateBatchDispatchSchema = deviceUpdateBatchRequestSchema.extend({
  executionId: executionIdSchema,
});

const deviceUpdateFinishDispatchSchema = deviceUpdateFinishRequestSchema.extend(
  {
    executionId: executionIdSchema,
  },
);

const deviceUpdateReconcileDispatchSchema =
  deviceUpdateReconcileRequestSchema.extend({
    executionId: executionIdSchema,
  });

const deviceCommandPollDispatchSchema = deviceCommandPollRequestSchema.extend({
  executionId: executionIdSchema,
});

const deviceExportDispatchSchema = deviceExportRequestSchema.extend({
  executionId: executionIdSchema,
});

const deviceImportDispatchSchema = deviceImportRequestSchema.extend({
  executionId: executionIdSchema,
});

/**
 * One export run, or the failure of a lost run (design section 5). Every outcome of the job
 * answers 200, so only a failed request retries.
 */
export async function handleDeviceExportDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/device-export')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = deviceExportDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.exportDevices(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: answer.outcome,
      ...answer,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (
      error instanceof DeviceExportError ||
      error instanceof DeviceSyncError
    )
      respond(response, 503, { error: error.code });
    else respond(response, 503, { error: 'device-export-unavailable' });
  }
  return true;
}

/**
 * One validation run, or the failure of a lost run (design section 6). Every outcome of the job
 * answers 200, so only a failed request retries.
 */
export async function handleDeviceImportDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/device-import')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = deviceImportDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.importDevices(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: answer.outcome,
      ...answer,
    });
  } catch (error) {
    if (error instanceof DispatchError)
      respond(response, error.statusCode, { error: error.code });
    else if (error instanceof z.ZodError)
      respond(response, 400, { error: 'invalid-payload' });
    else if (
      error instanceof DeviceImportError ||
      error instanceof DeviceSyncError
    )
      respond(response, 503, { error: error.code });
    else respond(response, 503, { error: 'device-import-unavailable' });
  }
  return true;
}

/** One write batch. Every Google outcome and every fenced result answers 200. */
export async function handleDeviceUpdateBatchDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/device-update-batch'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = deviceUpdateBatchDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.updateDevices(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status:
        answer.outcome === 'stopped'
          ? 'stopped'
          : answer.outcome === 'busy'
            ? 'busy'
            : 'completed',
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'device-update-unavailable');
  }
  return true;
}

/** The finish step of one job. It is idempotent (section 5.10). */
export async function handleDeviceUpdateFinishDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/device-update-finish'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const { executionId, ...input } = deviceUpdateFinishDispatchSchema.parse(
      await readJson(request),
    );
    const answer = await google.finishDeviceUpdate(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: answer.outcome === 'finished' ? 'finished' : answer.outcome,
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'device-update-unavailable');
  }
  return true;
}

/** One reconcile read: one operation, or every unknown operation (ruling 2). A numeric `batch`
 * runs the batch reconcile of a settled job batch (addendum section 10.4). */
export async function handleDeviceUpdateReconcileDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/device-update-reconcile'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const body = await readJson(request);
    // The reconcile flow adds an INT `batch` for a fan-out reconcile. The old reconcile sends the
    // field as null, so a null value keeps today's schema and `reconcileDeviceUpdate`.
    if (numericBatch(body)) {
      const input = jobBatchReconcileRequestSchema.parse(body);
      const answer = await google.reconcileJobBatch(input, context.signal);
      respond(response, 200, {
        executionId: input.executionId,
        correlationId: input.correlationId,
        status: answer.outcome,
        ...answer,
      });
      return true;
    }
    const { executionId, ...input } = deviceUpdateReconcileDispatchSchema.parse(
      withoutNullBatch(body),
    );
    const answer = await google.reconcileDeviceUpdate(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: 'completed',
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'device-update-unavailable');
  }
  return true;
}

/** One poll run. A numeric `batch` polls a job batch (addendum section 6.6). Every fenced result and
 * every GET answer answers 200. */
export async function handleDeviceCommandPollDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (
    request.method !== 'POST' ||
    request.url !== '/dispatch/device-command-poll'
  )
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const body = await readJson(request);
    // The poll flow adds an INT `batch` for a fan-out poll run. The old command poll sends the
    // field as null, so a null value keeps today's schema and `runPoll`.
    if (numericBatch(body)) {
      const input = jobBatchPollRequestSchema.parse(body);
      const answer = await google.runJobBatchPoll(input, context.signal);
      respond(response, 200, {
        executionId: input.executionId,
        correlationId: input.correlationId,
        status: answer.outcome,
        ...answer,
      });
      return true;
    }
    const { executionId, ...input } = deviceCommandPollDispatchSchema.parse(
      withoutNullBatch(body),
    );
    const answer = await google.pollDeviceCommands(input, context.signal);
    respond(response, 200, {
      executionId,
      correlationId: input.correlationId,
      status: answer.outcome === 'completed' ? 'completed' : 'settled',
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'device-command-poll-unavailable');
  }
  return true;
}

/** True when the body carries a numeric `batch`, the fan-out poll run of section 6.6. */
function numericBatch(body: unknown): boolean {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    typeof (body as { batch?: unknown }).batch === 'number'
  );
}

/** Drop a null or absent `batch` of the poll flow, so the old schema keeps its strict shape. */
function withoutNullBatch(body: unknown): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    return body;
  const copy = { ...(body as Record<string, unknown>) };
  if (copy['batch'] == null) delete copy['batch'];
  return copy;
}

/** One job batch of the fan-out pipeline. Every runner outcome answers 200 with its `outcome`. */
export async function handleJobBatchDispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: DispatchContext,
  google: GoogleWorker,
): Promise<boolean> {
  if (request.method !== 'POST' || request.url !== '/dispatch/job-batch')
    return false;
  if (rejected(request, response, context)) return true;
  try {
    const input = jobBatchRequestSchema.parse(await readJson(request));
    const answer = await google.runJobBatch(input, context.signal);
    respond(response, 200, {
      executionId: input.executionId,
      correlationId: input.correlationId,
      status: answer.outcome,
      ...answer,
    });
  } catch (error) {
    respondUpdateError(response, error, 'job-batch-unavailable');
  }
  return true;
}

function respondUpdateError(
  response: ServerResponse,
  error: unknown,
  unavailable: string,
): void {
  if (error instanceof DispatchError)
    respond(response, error.statusCode, { error: error.code });
  else if (error instanceof z.ZodError)
    respond(response, 400, { error: 'invalid-payload' });
  else if (error instanceof DeviceSyncError && error.code === 'attempt-fenced')
    respond(response, 200, { outcome: 'attempt-fenced', status: 'completed' });
  else if (error instanceof DeviceSyncError)
    respond(response, 503, { error: error.code });
  else respond(response, 503, { error: unavailable });
}

export function readDispatchSecret(path: string): string {
  const secret = readFileSync(path, 'utf8').replace(/\r?\n$/, '');
  if (
    secret.length < 32 ||
    secret.length > 512 ||
    secret.includes('\n') ||
    secret.includes('\r')
  ) {
    throw new Error(
      'WORKER_DISPATCH_SECRET_FILE must contain one line between 32 and 512 characters.',
    );
  }
  return secret;
}

function authorized(
  header: string | undefined,
  expectedSecret: string,
): boolean {
  const prefix = 'Bearer ';
  const provided = header?.startsWith(prefix)
    ? header.slice(prefix.length)
    : '';
  const expectedDigest = createHash('sha256').update(expectedSecret).digest();
  const providedDigest = createHash('sha256').update(provided).digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentLength = Number(request.headers['content-length'] ?? 0);
  if (!Number.isFinite(contentLength) || contentLength > maximumBodyBytes) {
    request.resume();
    throw new DispatchError(413, 'payload-too-large');
  }

  const chunks: Buffer[] = [];
  let byteCount = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteCount += bytes.byteLength;
    if (byteCount > maximumBodyBytes) {
      throw new DispatchError(413, 'payload-too-large');
    }
    chunks.push(bytes);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DispatchError(400, 'invalid-json');
  }
}

function validatePayload(value: unknown): SyntheticDispatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DispatchError(400, 'invalid-payload');
  }
  const payload = value as Record<string, unknown>;
  const keys = Object.keys(payload).sort();
  const allowedKeys = [
    'correlationId',
    'delayMilliseconds',
    'executionId',
    'marker',
  ];
  if (keys.some((key) => !allowedKeys.includes(key))) {
    throw new DispatchError(400, 'unknown-field');
  }
  if (!validIdentifier(payload.executionId, 64)) {
    throw new DispatchError(400, 'invalid-execution-id');
  }
  if (!validIdentifier(payload.correlationId, 128)) {
    throw new DispatchError(400, 'invalid-correlation-id');
  }
  if (
    typeof payload.marker !== 'string' ||
    payload.marker.length < 1 ||
    payload.marker.length > 256
  ) {
    throw new DispatchError(400, 'invalid-marker');
  }
  if (
    payload.delayMilliseconds !== undefined &&
    (!Number.isInteger(payload.delayMilliseconds) ||
      (payload.delayMilliseconds as number) < 0 ||
      (payload.delayMilliseconds as number) > maximumDelayMilliseconds)
  ) {
    throw new DispatchError(400, 'invalid-delay');
  }

  return {
    correlationId: payload.correlationId,
    delayMilliseconds: payload.delayMilliseconds as number | undefined,
    executionId: payload.executionId,
    marker: payload.marker,
  };
}

function validIdentifier(
  value: unknown,
  maximumLength: number,
): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maximumLength &&
    identifierPattern.test(value)
  );
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds === 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DispatchError(503, 'worker-stopping'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(new DispatchError(503, 'worker-stopping'));
    };
    signal.addEventListener('abort', abort, { once: true });
    timer.unref();
  });
}

function respond(response: ServerResponse, statusCode: number, body: object) {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

class DispatchError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string) {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
  }
}
