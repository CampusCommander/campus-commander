import { readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import {
  handleSyntheticDispatch,
  handleGoogleDispatch,
  handleDeviceSyncDispatch,
  handleUserSyncDispatch,
  handleEntitySyncDispatch,
  handleDeviceUpdateReconcileDispatch,
  handleDeviceCommandPollDispatch,
  handleJobBatchDispatch,
  handleJobStepDispatch,
  handleDeviceExportDispatch,
  handleDeviceImportDispatch,
  handleUserSchemaChangeDispatch,
  handleUserAttributeUpdateDispatch,
  handleUserAttributeReconcileDispatch,
  readDispatchSecret,
} from './dispatch';
import { GoogleWorker } from './google-connection';

const port = Number(process.env.PORT ?? 3001);
const dispatchSecretPath = process.env['WORKER_DISPATCH_SECRET_FILE'];
if (!dispatchSecretPath) {
  throw new Error('WORKER_DISPATCH_SECRET_FILE is required.');
}
const dispatchSecret = readDispatchSecret(dispatchSecretPath);
const stopping = new AbortController();
const google = new GoogleWorker();
/** The step frame of the new job model. The worker gives it the pool and the job file store. */
const jobSteps = {
  run: (
    input: Parameters<GoogleWorker['runJobStep']>[0],
    signal: AbortSignal,
  ) => google.runJobStep(input, signal),
};

const certificatePath = process.env['TLS_CERT_FILE'];
const keyPath = process.env['TLS_KEY_FILE'];
if (Boolean(certificatePath) !== Boolean(keyPath)) {
  throw new Error('TLS certificate and key files must be configured together.');
}
if (process.env['REQUIRE_TLS'] === 'true' && !certificatePath) {
  throw new Error('REQUIRE_TLS requires TLS certificate and key files.');
}

async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method === 'GET' && request.url === '/health/live') {
    respond(response, 200, { service: 'worker', status: 'live' });
    return;
  }

  if (
    request.method === 'GET' &&
    (request.url === '/health' || request.url === '/health/ready')
  ) {
    respond(response, 200, {
      service: 'worker',
      status: 'ready',
      checks: [{ name: 'process-started', status: 'ready' }],
    });
    return;
  }

  if (
    await handleSyntheticDispatch(request, response, {
      secret: dispatchSecret,
      signal: stopping.signal,
    })
  ) {
    return;
  }

  if (
    await handleGoogleDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleDeviceSyncDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleUserSyncDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleUserSchemaChangeDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleUserAttributeUpdateDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleUserAttributeReconcileDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleEntitySyncDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleDeviceUpdateReconcileDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleDeviceCommandPollDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleDeviceExportDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleJobBatchDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  if (
    await handleJobStepDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      jobSteps,
    )
  )
    return;
  if (
    await handleDeviceImportDispatch(
      request,
      response,
      { secret: dispatchSecret, signal: stopping.signal },
      google,
    )
  )
    return;
  respond(response, 404, { error: 'not-found' });
}

const handleRequest: RequestListener = (request, response) => {
  // Node ignores a request listener's result. A rejection stays unhandled, as before.
  void routeRequest(request, response);
};

const server =
  certificatePath && keyPath
    ? createSecureServer(
        {
          cert: readFileSync(certificatePath),
          key: readFileSync(keyPath),
          minVersion: 'TLSv1.2',
        },
        handleRequest,
      )
    : createServer(handleRequest);

server.listen(port, '0.0.0.0', () => {
  console.log(
    `Worker probe listening with ${certificatePath ? 'HTTPS' : 'HTTP'} on port ${port}`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    // A graceful stop of a batch settles the written parts and releases the lease
    // before the pool closes (design section 5.4). Each statement keeps its
    // query_timeout, so the wait stays bounded.
    stopping.abort();
    const deadline = setTimeout(() => server.closeAllConnections(), 15_000);
    deadline.unref();
    server.close((error) => {
      clearTimeout(deadline);
      if (error) {
        console.error('Worker shutdown failed');
        process.exitCode = 1;
      }
      void google.close().catch(() => {
        console.error('Worker database shutdown failed');
        process.exitCode = 1;
      });
    });
  });
}

function respond(response: ServerResponse, statusCode: number, body: object) {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
