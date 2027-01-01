import http from 'node:http';
import https from 'node:https';

const pages = new Set([
  '/',
  '/index.html',
  '/login',
  '/account',
  '/diagnostics',
  '/startup',
  '/setup',
]);
const getRoutes = new Set([
  '/api/application',
  '/api/auth/login',
  '/api/auth/callback',
  '/api/auth/session',
  '/api/auth/enrollment/status',
  '/api/diagnostics',
]);
const postRoutes = new Set([
  '/api/auth/logout',
  '/api/auth/preferences',
  '/api/auth/enrollment/start',
  '/api/auth/enrollment/operator',
  '/api/diagnostics/postgresql',
  '/api/diagnostics/redis',
  '/api/diagnostics/kestra',
  '/api/diagnostics/artifacts',
]);
const assets =
  /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:js|css|ico|png|svg|woff2?)$/;
const phase3Pages = new Set([
  '/invitation',
  '/invitations',
  '/platform-users',
  '/access/roles',
  '/access/collections',
  '/access/assignments',
  '/google-connection',
  '/customer-settings',
  '/schools',
  '/devices',
  '/users',
  '/fleet-status',
  '/job-settings',
  '/audit-records',
]);
const invitationReads = new Set([
  '/api/auth/invitations',
  '/api/auth/invitations/status',
]);
const invitationWrites = new Set([
  '/api/auth/invitations',
  '/api/auth/invitations/redeem',
]);
const invitationChange =
  /^\/api\/auth\/invitations\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/(?:confirm|revoke)$/;
const principalRead =
  /^\/api\/platform-users(?:\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?:\/receipts)?)?$/;
const principalWrite =
  /^\/api\/platform-users\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/(?:review|access)$/;
// Card S1-B5: the access reads and writes. Every write is a POST, and a delete carries the
// /delete suffix (S1 design :191, :201). Both rules join the readable and writable sets under
// phase 3 only, and each ID is the lower-case UUID form of the rules above.
const accessIdPath =
  '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const accessRead = new RegExp(
  `^/api/access/(?:me|permissions|org-units|roles(?:/${accessIdPath})?|collections(?:/${accessIdPath})?|assignments)$`,
);
const accessWrite = new RegExp(
  `^/api/access/(?:org-units/refresh|roles(?:/${accessIdPath}(?:/delete)?)?|collections(?:/${accessIdPath}(?:/delete)?)?|assignments(?:/${accessIdPath}/delete)?)$`,
);
const connectionRead =
  /^\/api\/google-connection(?:\/health|\/credentials|\/drive|\/candidates\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/;
const connectionWrite =
  /^\/api\/google-connection\/(?:health\/check|check|drive|credentials\/(?:rotate-key|disconnect)|replacements(?:\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/activate)?|candidates(?:\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/confirm)?)$/;
// The three Drive routes of design section 1: the access read, the session mint, and the tab
// list of one file. A Drive file ID holds 1 to 128 letters, digits, hyphens, or underscores.
const driveRead =
  /^\/api\/google\/drive(?:\/files\/[A-Za-z0-9_-]{1,128}\/tabs)?$/;
const driveWrite = /^\/api\/google\/drive\/session$/;
const customerRead =
  /^\/api\/customer(?:\/time-zone|\/receipts\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/;
// Card B8: the job settings state and one save receipt. The save takes the bare path.
const jobSettingsRead =
  /^\/api\/job-settings(?:\/receipts\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/;
const schoolIdPath =
  '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const schoolRead = new RegExp(
  `^/api/schools(?:/(?:${schoolIdPath}(?:/audit)?|reviews/${schoolIdPath}))?$`,
);
const schoolWrite = new RegExp(
  `^/api/schools/reviews(?:/${schoolIdPath}/confirm)?$`,
);
// Audit cards 11 and 14: the two audit reads, the change report start, and the report file
// of one report job. The file route names the RPT display ID form of its own route.
const auditRead = /^\/api\/audit\/(?:records|people)$/;
const auditReportWrite = /^\/api\/audit\/reports$/;
const auditReportFile = /^\/api\/audit\/reports\/RPT-\d{3,}\/file$/;
const deviceRead = /^\/api\/devices\/[A-Za-z0-9_-]{1,128}$/;
// The users read of design card K8: the sync state, the organization unit list, the attribute
// category cache, and one user. Card K15 adds the plan read, the plan create, and the plan
// confirm write. Card K23 adds the value preview read, its rows, its create, and its confirm.
// Users S4-B3 adds the same four routes for an account preview, the destination picker, and the
// actions of one user. The two preview words, the picker word, and the reset word are never a
// user ID.
const userRead =
  /^\/api\/users\/(?:sync|org-units|account-org-units|attribute-categories|attribute-categories\/plans\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|(?:attribute|account)-previews\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?:\/targets)?|(?!(?:attribute-previews|account-previews|account-org-units|password-resets|exports|imports)(?:\/|$))[A-Za-z0-9_-]{1,128}(?:\/account-actions)?)$/;
// Users S4-R2: the password reset of one user, and the outcome of one reset by its request ID. The
// POST stays outside userWrite, whose bodies get 98,304 bytes. It keeps the default 4,096-byte cap.
const passwordResetWrite = '/api/users/password-resets';
const passwordResetRead =
  /^\/api\/users\/password-resets\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// Users S5-B5: the user export routes. `exports` is never a user ID, and the export body caps at
// 98,304 bytes, as the body of a report with 100 attribute keys takes about 41 KB.
const userWrite =
  /^\/api\/users\/(?:sync|query|by-ids|freshness|selection(?:\/(?:ops|refresh|resolve))?|domain\/refresh|attribute-categories\/refresh|attribute-categories\/plans(?:\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/confirm)?|(?:attribute|account)-previews(?:\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/confirm)?|exports)$/;
// A selection preview carries up to 100 changes, and an edit list carries up to 2,500 edits on 500
// users (E17), each with a requested list and a baseline list (B section 3). The preview POST
// alone takes its own cap. The API computes the same bound in user-attribute-previews.ts.
const userPreviewWrite = /^\/api\/users\/attribute-previews$/;
/**
 * The cap of the value preview POST, in wire bytes: 64 MiB. The owner set the in-grid change
 * cap on 2026-11-25: "For in grid changes make it 64mb." The API computes the same cap in
 * user-attribute-previews.ts.
 */
export const userPreviewBodyLimit = 67108864;
const devicePage = /^\/devices\/(?!update$)[A-Za-z0-9_-]{1,128}$/;
const userPage = /^\/users\/[A-Za-z0-9_-]{1,128}$/;
const deviceWrite =
  /^\/api\/devices\/(?:sync|query|groups|by-ids|freshness|selection(?:\/(?:ops|refresh|resolve))?|domain\/refresh)$/;
const jobDisplayIdPath =
  '(?:UPD|REF|CMD|STS|EXP|IMP|CAT|UAT|CHG|RPT|UAC)-\\d{3,}';
const previewIdPath =
  '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
// The routes of design section 1. A file route names the job kind of its own display ID, so an
// export file never answers for an import job and the reverse.
const exportDisplayIdPath = 'EXP-\\d{3,}';
const importDisplayIdPath = 'IMP-\\d{3,}';
const deviceExportFile = new RegExp(
  `^/api/devices/exports/${exportDisplayIdPath}/file$`,
);
const userExportFile = new RegExp(
  `^/api/users/exports/${exportDisplayIdPath}/file$`,
);
const deviceExportWrite = /^\/api\/devices\/exports$/;
const deviceImportReport = new RegExp(
  `^/api/devices/imports/${importDisplayIdPath}/report$`,
);
const deviceImportRejected = new RegExp(
  `^/api/devices/imports/${importDisplayIdPath}/rejected$`,
);
const deviceImportWrite = new RegExp(
  `^/api/devices/imports(?:/${importDisplayIdPath}/(?:revalidate|execute|cancel)|/drive)?$`,
);
// Users S5-B7: the user import validation routes without Execute. `report` and `rejected` are
// reads; `cancel`, `revalidate`, and the upload are POST alone. `execute` and `drive` stay closed.
const userImportReport = new RegExp(
  `^/api/users/imports/${importDisplayIdPath}/report$`,
);
const userImportRejected = new RegExp(
  `^/api/users/imports/${importDisplayIdPath}/rejected$`,
);
const userImportWrite = new RegExp(
  `^/api/users/imports(?:/${importDisplayIdPath}/(?:cancel|revalidate))?$`,
);
// The two paths that stream their body. Every other POST buffers its body under a cap.
export const importUploadPath = ['/api/devices/imports', '/api/users/imports'];
// The cap of the streamed upload: 1 GiB, the bound of design section 4.
export const importUploadLimit = 1073741824;
/**
 * Body deadlines in milliseconds. The upload streams a file of up to 1 GiB, so a POST to the
 * upload path alone takes the long deadline. Every other request keeps the ten-second deadline
 * of the base.
 */
export const requestDeadlines = { request: 10000, importUpload: 1800000 };
const jobRead = new RegExp(
  `^/api/jobs(?:/(?:activity|requesters|${jobDisplayIdPath}(?:/operations|/attribute-rows|/account-rows|/user-import-rows|/schedule|/executions|/targets)?))?$`,
);
// The schedule list and the read by schedule ID of slice 11c1 (Ruling 6 and Ruling 2).
const scheduleRead = /^\/api\/job-schedules(?:\/SCH-\d{3,})?$/;
// An operation number is a whole number from 1. The route rejects the rest. The cancel route
// takes no part of the path after the display ID. The schedule writes of slice 11a are the create
// and the four POST actions of Ruling 6.
const jobWrite = new RegExp(
  `^/api/jobs/(?:activity/seen|${jobDisplayIdPath}/(?:cancel|schedule(?:/(?:change|pause|resume|delete))?|operations/[1-9]\\d{0,8}/reconcile))$`,
);
const deviceUpdateRead = new RegExp(
  `^/api/devices/updates/(?:access|org-units|previews/${previewIdPath}(?:/targets)?)$`,
);
const deviceUpdateWrite = new RegExp(
  `^/api/devices/updates/(?:access/check|previews|previews/${previewIdPath}/confirm)$`,
);
// One edit list carries up to 2,500 edits, so it alone takes the larger device-write body.
const deviceUpdateEdit = /^\/api\/devices\/updates\/edit-previews$/;
// The two action families of design section 7. Each family keeps one permission and one menu entry.
const deviceActionRead = new RegExp(
  `^/api/devices/(?:commands|status-changes)/previews/${previewIdPath}(?:/targets)?$`,
);
const deviceActionWrite = new RegExp(
  `^/api/devices/(?:commands|status-changes)/previews(?:/${previewIdPath}/confirm)?$`,
);
const jobPage = new RegExp(
  `^/jobs(?:/${jobDisplayIdPath}|/schedules/SCH-\\d{3,})?$`,
);
const finish = (response, status, message) => {
  // The request deadline can answer a slow body first. That answer owns the connection, so a
  // later refusal must not write a second status line.
  if (response.headersSent) return response.destroy();
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(message);
};

/** Copy an upstream answer. Every route keeps the base headers. */
function responseHeaders(incoming, api, download = false) {
  const source = incoming.headers;
  const headers = {
    'content-type': source['content-type'] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  };
  if (api)
    for (const name of ['set-cookie', 'location', 'x-correlation-id']) {
      if (source[name]) headers[name] = source[name];
    }
  // Only a file download names its file. Every other route drops the header, as the base does.
  if (api && download && source['content-disposition'])
    headers['content-disposition'] = source['content-disposition'];
  return headers;
}

/**
 * The body deadline of one request, in milliseconds. Only a POST to the exact upload path takes
 * the long deadline. A GET or HEAD on that path, with or without its query, keeps the ordinary
 * deadline, because neither method uploads a file.
 */
export function requestDeadline(method, path, deadlines = requestDeadlines) {
  return method === 'POST' &&
    importUploadPath.includes((path ?? '').split('?')[0])
    ? deadlines.importUpload
    : deadlines.request;
}

/**
 * Upstream idle timeouts in milliseconds. Node applies `timeout` to socket inactivity.
 * The event stream pings every 25 seconds, so 75 seconds allows two missed pings.
 */
export const upstreamTimeouts = { request: 45000, events: 75000 };

/**
 * The event stream takes the event idle timeout. The one stream of `/api/events` carries the job
 * feed and the device feed, so it holds the connection open between pings.
 */
const eventStreams = new Set(['/api/events']);

/** Proxy only released pages and bounded application requests. */
export async function proxyApplication(
  request,
  response,
  upstreams,
  publicOrigin,
  phase = 2,
  timeouts = upstreamTimeouts,
) {
  const path = request.url ?? '';
  if (
    path.length > 4096 ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('..') ||
    path.includes('\\')
  )
    return finish(response, 404, 'Route unavailable.\n');
  if (request.headers.host !== new URL(publicOrigin).host)
    return finish(response, 421, 'Use the configured application address.\n');
  const pathname = path.split('?')[0];
  const readable =
    getRoutes.has(pathname) ||
    (phase === 3 &&
      (invitationReads.has(pathname) ||
        principalRead.test(pathname) ||
        accessRead.test(pathname) ||
        connectionRead.test(pathname) ||
        driveRead.test(pathname) ||
        customerRead.test(pathname) ||
        jobSettingsRead.test(pathname) ||
        pathname === '/api/schools/references' ||
        eventStreams.has(pathname) ||
        deviceRead.test(pathname) ||
        userRead.test(pathname) ||
        passwordResetRead.test(pathname) ||
        schoolRead.test(pathname) ||
        auditRead.test(pathname) ||
        auditReportFile.test(pathname) ||
        jobRead.test(pathname) ||
        scheduleRead.test(pathname) ||
        deviceUpdateRead.test(pathname) ||
        deviceActionRead.test(pathname) ||
        userExportFile.test(pathname) ||
        deviceExportFile.test(pathname) ||
        deviceImportReport.test(pathname) ||
        deviceImportRejected.test(pathname) ||
        userImportReport.test(pathname) ||
        userImportRejected.test(pathname)));
  const writable =
    postRoutes.has(pathname) ||
    (phase === 3 &&
      (invitationWrites.has(pathname) ||
        invitationChange.test(pathname) ||
        principalWrite.test(pathname) ||
        accessWrite.test(pathname) ||
        connectionWrite.test(pathname) ||
        driveWrite.test(pathname) ||
        pathname === '/api/customer/settings' ||
        pathname === '/api/customer/time-zone' ||
        pathname === '/api/job-settings' ||
        pathname === '/api/schools/references/refresh' ||
        deviceWrite.test(pathname) ||
        userWrite.test(pathname) ||
        pathname === passwordResetWrite ||
        schoolWrite.test(pathname) ||
        auditReportWrite.test(pathname) ||
        jobWrite.test(pathname) ||
        deviceUpdateWrite.test(pathname) ||
        deviceUpdateEdit.test(pathname) ||
        deviceActionWrite.test(pathname) ||
        deviceExportWrite.test(pathname) ||
        deviceImportWrite.test(pathname) ||
        userImportWrite.test(pathname)));
  const api = readable || writable;
  const page =
    pages.has(pathname) ||
    (phase === 3 &&
      (phase3Pages.has(pathname) ||
        devicePage.test(pathname) ||
        userPage.test(pathname) ||
        jobPage.test(pathname)));
  if (!api && !page && !assets.test(pathname))
    return finish(response, 404, 'Route unavailable.\n');
  // The one event stream answers GET alone. A HEAD request would open an upstream event stream,
  // so it is refused here before any upstream request starts.
  if (pathname === '/api/events' && request.method !== 'GET')
    return finish(response, 405, 'Method unavailable.\n');
  const methodAllowed =
    request.method === 'POST'
      ? writable
      : ['GET', 'HEAD'].includes(request.method) && (!api || readable);
  if (!methodAllowed) return finish(response, 405, 'Method unavailable.\n');
  // The import upload streams its file to the API. Every other POST buffers its body under a
  // cap, so a refusal answers before any upstream request starts.
  const upload =
    request.method === 'POST' && importUploadPath.includes(pathname);
  let body;
  if (request.method === 'POST' && !upload) {
    const limit =
      phase === 3 && userPreviewWrite.test(pathname)
        ? // One value preview carries up to 2,500 edits on 500 users (E17).
          userPreviewBodyLimit
        : phase === 3 &&
            (principalWrite.test(pathname) ||
              accessWrite.test(pathname) ||
              deviceWrite.test(pathname) ||
              userWrite.test(pathname) ||
              deviceUpdateEdit.test(pathname))
          ? // Device and user bodies carry ID batches and set filters. A user ID batch carries
            // up to 500 user IDs (about 12 KB), and a user filter names many organization units.
            // An edit list carries up to 2,500 edits.
            98304
          : phase === 3 &&
              [
                '/api/google-connection/candidates',
                '/api/google-connection/replacements',
                '/api/schools/reviews',
              ].includes(pathname)
            ? 65536
            : 4096;
    // A declared size above the cap refuses before any body arrives, so a large upload never
    // reaches memory. A chunked request has no declared size and the loop below counts its bytes.
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit)
      return finish(response, 413, 'The request exceeds the size limit.\n');
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > limit)
          return finish(response, 413, 'The request exceeds the size limit.\n');
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    } catch {
      return finish(response, 400, 'The request body is invalid.\n');
    }
  }
  // The request deadline answered this request and closed its stream. Send nothing upstream.
  if (response.headersSent) return;
  const target = upstreams[api ? 'api' : 'frontend'];
  const transport = target.url.protocol === 'https:' ? https : http;
  const headers = {
    host: target.url.host,
    accept: request.headers.accept ?? '*/*',
  };
  if (api) {
    if (
      pathname === '/api/auth/enrollment/operator' &&
      typeof request.headers.authorization === 'string'
    )
      headers.authorization = request.headers.authorization;
    for (const name of ['cookie', 'origin', 'x-csrf-token', 'content-type']) {
      if (typeof request.headers[name] === 'string')
        headers[name] = request.headers[name];
    }
  }
  if (body) headers['content-length'] = body.length;
  // A refused upload must not answer 502 from the upstream request it cancelled.
  let refused = false;
  const upstream = transport.request(
    target.url,
    {
      path,
      method: request.method,
      headers,
      ca: target.ca,
      rejectUnauthorized: true,
      timeout: eventStreams.has(pathname) ? timeouts.events : timeouts.request,
    },
    (incoming) => {
      response.writeHead(
        incoming.statusCode ?? 502,
        responseHeaders(
          incoming,
          api,
          deviceExportFile.test(pathname) ||
            userExportFile.test(pathname) ||
            deviceImportRejected.test(pathname) ||
            userImportRejected.test(pathname) ||
            auditReportFile.test(pathname),
        ),
      );
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    },
  );
  upstream.on('timeout', () =>
    upstream.destroy(new Error('The application request timed out.')),
  );
  upstream.on('error', () => {
    if (refused) return;
    if (!response.headersSent)
      finish(response, 502, 'The application service is unavailable.\n');
    else response.destroy();
  });
  response.once('close', () => upstream.destroy());
  if (upload) {
    // Count the bytes as they pass, so the edge never holds the file. The cap answers 413 and
    // stops the transfer to the API. The refused request then ends, as a buffered refusal does,
    // so a client that keeps sending holds no stream.
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (refused || size <= importUploadLimit) return;
      refused = true;
      request.unpipe(upstream);
      upstream.destroy();
      finish(response, 413, 'The request exceeds the size limit.\n');
      request.destroy();
    });
    request.once('error', () => upstream.destroy());
    request.pipe(upstream);
    return;
  }
  upstream.end(body);
}
