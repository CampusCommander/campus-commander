import {
  evidenceSecurity,
  captureEvidenceOutput,
} from './evidence-security.mjs';
import { qualifyPhase3RouteSecurity } from './phase3-route-security.mjs';
import { qualifyGoogleLifecycleApi } from './google-lifecycle.mjs';
import { qualifySchoolReferencesApi } from './school-references.mjs';
import { qualifyDevicesApi } from './devices-api.mjs';
import { qualifyDevicesBrowser } from './devices-browser.mjs';
import { qualifyGoogleHealth } from './google-health.mjs';
import { qualifyCustomerSettings } from './customer-settings.mjs';
import { qualifyGoogleWorker } from './google-connection-worker.mjs';
import { qualifyGoogleConnectionApi } from './google-connection-api.mjs';
import { qualifyAccessRevocationBrowser } from './access-revocation-browser.mjs';
import { qualifyAccessRevocation } from './access-revocation-api.mjs';
import { openSignInPage } from './browser-recovery.mjs';
import {
  freePort,
  isBindConflict,
  startWithPortRecovery,
} from './host-ports.mjs';
import {
  pairingCodeWaitMs,
  systemClock,
  waitForPairingCode,
} from './pairing-code.mjs';
import { reviewSessionKeys } from './review-session.mjs';
import {
  RunLifecycle,
  errorText,
  stopChild,
  teardownBounds,
} from './run-lifecycle.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  randomBytes,
  sign,
} from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createClient } from 'redis';
import {
  loadMigrations,
  migrate,
  provision,
} from '../deployment/postgres/index.mjs';
import {
  applicationRedisAcl,
  redisImage,
  renderRedis,
} from '../deployment/redis/runtime.mjs';
import { changeApplicationAccess } from '../deployment/bootstrap/application-access.mjs';
import {
  initializeBootstrap,
  generateBootstrapCredential,
} from '../deployment/bootstrap/access.mjs';
import { enrollAdministrator } from '../deployment/installer/application-enrollment.mjs';
import { startSetupUpload } from '../deployment/installer/setup-upload.mjs';
import { createBootstrapEdge } from '../deployment/bootstrap/edge.mjs';
import { startKestraFixture } from './kestra-fixture.mjs';
import {
  MOCK_GROUP_ROLE_USER_IDS,
  mockReviewSettings,
  startAdminSdkMock,
  startMockExitGuard,
} from './admin-sdk-mock-fixture.mjs';
import { qualifyAdminSdkMockIntegration } from './admin-sdk-mock-integration.mjs';
import { measureP3PageLatency } from './p3-page-benchmark.mjs';
import {
  measureEntityKitTiming,
  measureExportTiming,
  measureGridPageTiming,
  measureFeedTiming,
} from './entity-kit-timing.mjs';
import { chromium, expect } from '@playwright/test';
import { auditAccessibility as auditPageAccessibility } from './accessibility.mjs';
import { qualifyInvitationBrowser } from './invitations-browser.mjs';
import {
  reviewIdentities,
  reviewIdentityPage,
} from './client-review-identity.mjs';
import { qualificationHeldSignIn } from './qualification-sign-in.mjs';
import {
  prepareOuAccessReview,
  refreshOrgUnitHierarchy,
  reviewScenario as selectedReviewScenario,
} from './ou-access-review.mjs';
import { labelled, readGateSettings } from './google-read-gate-fixture.mjs';

// The read gate stands between the app and Google. Each other mode has null here.
const readGate = readGateSettings();
// The card that labels each container and network of the run. Its teardown also removes the volumes.
// The mock lane takes the card from CC_CARD when the run names one.
const card =
  readGate?.card ??
  (process.env.CC_MOCK_INTEGRATION === '1' ? process.env.CC_CARD : undefined);
const docker = (...args) =>
  execFileSync('docker', labelled(card, args), {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
// The same call without blocking. Teardown removes containers in parallel.
const dockerAsync = (...args) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      args,
      {
        encoding: 'utf8',
        // A teardown docker call keeps its own bound. A daemon that does not
        // answer must not hold the end of the run.
        timeout: teardownBounds.dockerCallMs,
        killSignal: 'SIGKILL',
      },
      (error) => resolve(error ?? null),
    );
  });

/**
 * Start the independent cleaner for a mock-backed review environment.
 *
 * The supervisor runs in its own session, so a task runner that ends this
 * process with a signal does not end the supervisor. It watches a heartbeat
 * file and the process ID, then removes the containers, the network, and the
 * run directory.
 */
async function startReviewSupervisor({ directory, names, network }) {
  const heartbeatFile = join(directory, 'review-heartbeat');
  const specPath = join(directory, 'review-supervisor.json');
  await writeFile(heartbeatFile, `${Date.now()}\n`);
  await writeFile(
    specPath,
    `${JSON.stringify(
      {
        pid: process.pid,
        heartbeatFile,
        containers: [...names],
        network,
        directory,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  const child = spawn(
    'setsid',
    [
      '-f',
      process.execPath,
      'api-e2e/client-review-mock-supervisor.mjs',
      specPath,
    ],
    { detached: true, stdio: 'ignore' },
  );
  child.on('error', () => undefined);
  child.unref();
  const heartbeat = setInterval(
    () => writeFile(heartbeatFile, `${Date.now()}\n`).catch(() => undefined),
    2000,
  );
  heartbeat.unref();
  return heartbeat;
}
const packaged = process.env.CC_AUTH_PACKAGED_IMAGES === 'true';
const clientReview = process.env.CC_CLIENT_REVIEW === '1';
// The limit of the auth test. The review mode runs without a limit, because
// the reviewer drives it. The integration run keeps the 300 s limit.
const testLimitMs = clientReview ? Infinity : 300000;
const reviewGoogle = process.env.CC_CLIENT_REVIEW_GOOGLE ?? '';
assert.ok(
  ['', 'admin-sdk-mock', 'read-gate'].includes(reviewGoogle),
  'CC_CLIENT_REVIEW_GOOGLE must be unset, admin-sdk-mock, or read-gate.',
);
const mockReview = reviewGoogle === 'admin-sdk-mock';
assert.ok(
  !mockReview || clientReview,
  'CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock requires CC_CLIENT_REVIEW=1.',
);
const mockIntegration = process.env.CC_MOCK_INTEGRATION === '1';
assert.ok(
  !mockIntegration || mockReview,
  'CC_MOCK_INTEGRATION=1 requires CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock.',
);
// The EK-Q0 timing run needs the mock review stack and the branch that returns
// after the integration checks, so it refuses a full integration run.
const entityKitTiming = process.env.CC_ENTITY_KIT_TIMING === '1';
assert.ok(
  !entityKitTiming || mockReview,
  'CC_ENTITY_KIT_TIMING=1 requires CC_CLIENT_REVIEW_GOOGLE=admin-sdk-mock.',
);
assert.ok(
  !entityKitTiming || !mockIntegration,
  'CC_ENTITY_KIT_TIMING=1 refuses CC_MOCK_INTEGRATION=1.',
);
// The review scenario of S1 design section 3.12. An unset variable answers
// null, and a conflicting run throws before the stack starts.
const scenario = selectedReviewScenario(process.env);
const applicationPhase = Number(process.env.CC_AUTH_PHASE ?? 2);
assert.ok([2, 3].includes(applicationPhase));
assert.ok(!clientReview || (applicationPhase === 3 && !packaged));
const evidenceDirectory = `dist/phase-${applicationPhase}-evidence`;
const auditAccessibility = (page, name) =>
  auditPageAccessibility(page, name, evidenceDirectory);
const applicationImages = {
  api: process.env.CC_AUTH_API_IMAGE ?? 'campus-commander/api:cc-6',
  frontend:
    process.env.CC_AUTH_FRONTEND_IMAGE ?? 'campus-commander/frontend:cc-6',
  worker: process.env.CC_AUTH_WORKER_IMAGE ?? 'campus-commander/worker:cc-6',
};
// The host port choice and the API start recovery live in host-ports.mjs, so
// a unit test can drive the daemon's port conflict.

/**
 * Send one request. `raw` is a body that is no JSON value. `onRequest` gets the client request, so a
 * caller can close its socket before the answer.
 */
function request(
  url,
  {
    ca,
    cookie,
    method = 'GET',
    body,
    raw: payload = body === undefined ? undefined : JSON.stringify(body),
    headers = {},
    timeout = 10_000,
    onRequest,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request(
      target,
      {
        ca,
        method,
        timeout,
        ...(target.hostname === 'host.docker.internal'
          ? {
              lookup: (_host, _options, done) =>
                done(null, [{ address: '127.0.0.1', family: 4 }]),
            }
          : {}),
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          evidenceSecurity.observeResponse(res.headers, text);
          resolve({ status: res.statusCode, headers: res.headers, text });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Request timed out.')));
    onRequest?.(req);
    req.end(payload);
  });
}

test(
  clientReview
    ? 'Interactive client review with synthetic Google services'
    : 'OIDC, Redis sessions, permission checks, CSRF, revocation, and API restart',
  { timeout: testLimitMs },
  async (t) => {
    const startedAt = Date.now();
    const id = randomUUID();
    const directory = await mkdtemp(join(tmpdir(), 'cc-phase2-auth-'));
    const secretRoot = join(directory, 'secrets');
    const names = [`cc-phase2-db-${id}`, `cc-phase2-redis-${id}`];
    const network = `cc-phase2-${id}`;
    const clients = [];
    const children = [];
    let issuerServer;
    let edgeServer;
    let browser;
    let redis;
    let mockWatch;
    let mockExit;
    // The teardown runs from the test finally and from the limit abort of the
    // run lifecycle. Each step keeps a bound, so a call that never settles
    // cannot hold the end of the run. A step that fails or exceeds its bound
    // is reported and the next step still runs.
    const teardown = async (step) => {
      // A failure elsewhere must not hide a stopped mock. The report runs
      // before the teardown removes the container, and the run stays nonzero.
      if (mockExit?.report()) process.exitCode = 1;
      mockWatch?.stop();
      // The review environment stopped with its temporary data.
      if (clientReview)
        await step(
          'remove the review runtime record',
          () => rm('dist/client-review/runtime.json', { force: true }),
          teardownBounds.serverMs,
        );
      if (browser)
        await step(
          'close the browser',
          () => browser.close(),
          teardownBounds.browserMs,
        );
      if (edgeServer)
        await step(
          'close the edge server',
          async () => {
            edgeServer.closeAllConnections();
            await new Promise((resolve) => edgeServer.close(resolve));
          },
          teardownBounds.serverMs,
        );
      await step(
        'stop the child processes',
        () =>
          Promise.allSettled(
            children.map((child) =>
              stopChild(child, { label: 'child process' }),
            ),
          ),
        teardownBounds.childGraceMs + teardownBounds.childKillMs + 1000,
      );
      if (redis?.isOpen) redis.destroy();
      if (issuerServer)
        await step(
          'close the issuer server',
          () => new Promise((resolve) => issuerServer.close(resolve)),
          teardownBounds.serverMs,
        );
      await step(
        'end the clients',
        () => Promise.allSettled(clients.map((client) => client.end())),
        teardownBounds.clientMs,
      );
      // A task runner can end this process a few seconds after the stop
      // signal. Remove the containers in parallel and the temporary data at
      // the same time, so both finish inside that window.
      const removal = await step(
        'remove the run directory and the containers',
        () =>
          Promise.allSettled([
            rm(directory, { recursive: true, force: true }),
            ...names.map((name) =>
              dockerAsync('rm', '-f', ...(card ? ['-v'] : []), name),
            ),
          ]),
        teardownBounds.filesMs + teardownBounds.containerMs,
      );
      // A container can write until it stops, and this folder can hold data of real accounts.
      if (readGate)
        await step(
          'remove the run directory again',
          () => rm(directory, { recursive: true, force: true }),
          teardownBounds.filesMs,
        );
      if (removal.value) {
        const leftInPlace = removal.value.filter(
          (entry) =>
            entry.status === 'rejected' || entry.value instanceof Error,
        ).length;
        if (leftInPlace)
          process.stderr.write(
            `Teardown left ${leftInPlace} entries in place. Check the review containers and the run directory.\n`,
          );
      }
      await step(
        'remove the network',
        () => dockerAsync('network', 'rm', network),
        teardownBounds.networkMs,
      );
    };
    // The node:test limit aborts this signal. The abort starts the teardown
    // and ends the process, so a limit does not leave the runner waiting for
    // the test function.
    const lifecycle = new RunLifecycle({
      label: 'auth',
      signal: t.signal,
      limitMs: testLimitMs,
    });
    lifecycle.bindTeardown(teardown);
    lifecycle.watch();
    try {
      lifecycle.enter('create the network');
      docker('network', 'create', network);
      await mkdir(secretRoot, { recursive: true, mode: 0o700 });
      const secret = async (name, value) => {
        evidenceSecurity.register('deployment-secret', value);
        await writeFile(join(secretRoot, name), value, { mode: 0o600 });
        return { provider: 'file', path: `/run/secrets/${name}` };
      };
      for (const token of [
        'synthetic-access-token',
        'synthetic-connection-token',
        'synthetic-customer-token',
        'synthetic-domain-token',
        'synthetic-ou-token',
        'synthetic-upload-secret',
        'synthetic-private-provider-diagnostic',
      ])
        evidenceSecurity.register('provider-secret', token);
      const password = randomUUID();
      let oidcPassword = password;
      const cert = join(directory, 'tls.crt'),
        privateKey = join(directory, 'tls.key');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          privateKey,
          '-out',
          cert,
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost,DNS:host.docker.internal,IP:127.0.0.1',
        ],
        { stdio: 'ignore' },
      );
      const ca = await readFile(cert);
      const tlsKey = await readFile(privateKey);
      evidenceSecurity.register('tls-private-key', tlsKey);
      // The API and edge ports sit below Docker's automatic host port range.
      // The initial API start can move the API port when the daemon refuses
      // it, so the dependent origin is written after that start.
      let apiPort = await freePort();
      const edgePort = await freePort();
      let apiOrigin = `https://127.0.0.1:${apiPort}`;
      const publicOrigin = `https://127.0.0.1:${edgePort}`;
      const config = JSON.parse(
        await readFile('deployment/examples/all-docker.json', 'utf8'),
      );
      const dbImage = JSON.parse(
        await readFile('deployment/postgres/qualification.json', 'utf8'),
      ).image;
      docker(
        'run',
        '-d',
        '--name',
        names[0],
        '--network',
        network,
        '-e',
        `POSTGRES_PASSWORD=${password}`,
        '-p',
        '127.0.0.1::5432',
        // The accounts of a live run stay in memory. No volume keeps them.
        ...(readGate ? ['--tmpfs', '/var/lib/postgresql'] : []),
        dbImage,
      );
      const dbPort = Number(
        docker('port', names[0], '5432/tcp').split(':').at(-1),
      );
      let admin;
      for (let attempt = 0; attempt < 100; attempt++) {
        const candidate = new pg.Client({
          host: '127.0.0.1',
          port: dbPort,
          user: 'postgres',
          password,
          connectionTimeoutMillis: 1000,
        });
        try {
          await candidate.connect();
          admin = candidate;
          clients.push(admin);
          break;
        } catch {
          await candidate.end();
          await delay(100);
        }
      }
      assert.ok(admin, 'PostgreSQL did not start.');
      await provision(admin, {
        application: {
          database: 'cc-app',
          role: 'cc-app',
          password,
          migrationRole: 'cc-migrator',
          migrationPassword: password,
        },
        kestra: { database: 'cc-kestra', role: 'cc-kestra', password },
      });
      const migrator = new pg.Client({
        host: '127.0.0.1',
        port: dbPort,
        user: 'cc-migrator',
        database: 'cc-app',
        password,
      });
      await migrator.connect();
      clients.push(migrator);
      await migrate(migrator, {
        migrations: await loadMigrations(),
        runtimeRole: 'cc-app',
      });
      await migrate(migrator, {
        migrations: await loadMigrations(),
        runtimeRole: 'cc-app',
      });
      const runtime = new pg.Client({
        host: '127.0.0.1',
        port: dbPort,
        user: 'cc-app',
        database: 'cc-app',
        password,
      });
      await runtime.connect();
      clients.push(runtime);
      await assert.rejects(
        runtime.query('UPDATE cc.application_principals SET enabled=true'),
        /permission denied/,
      );
      await assert.rejects(
        runtime.query('DELETE FROM cc.security_events'),
        /permission denied/,
      );

      config.phase = applicationPhase;
      if (applicationPhase === 3) {
        config.googleConnection = {
          additionalKeys: [
            {
              keyId: 'synthetic-google-key-2',
              encryptionKeySecretRef: await secret(
                'google-credential-key-2',
                randomBytes(32),
              ),
            },
          ],
          keyId: 'synthetic-google-key',
          encryptionKeySecretRef: await secret(
            'google-credential-key',
            randomBytes(32),
          ),
        };
      }
      // A mock-backed run and a run behind the read gate reach Google over the network, so they
      // load no preload.
      if (applicationPhase === 3 && !mockReview && !readGate) {
        await writeFile(
          join(directory, 'google-connection-preload.cjs'),
          await readFile('api-e2e/google-connection-preload.cjs'),
        );
      }
      config.services.edge.access = 'application';
      config.services.applicationDatabase.endpoint.url = `postgresql://${names[0]}:5432`;
      config.services.applicationDatabase.database = 'cc-app';
      config.services.applicationDatabase.role = 'cc-app';
      config.services.applicationDatabase.passwordSecretRef = await secret(
        'database-password',
        password,
      );
      config.services.kestraDatabase.endpoint.url = `postgresql://${names[0]}:5432`;
      config.services.kestraDatabase.database = 'cc-kestra';
      config.services.kestraDatabase.role = 'cc-kestra';
      config.services.kestraDatabase.passwordSecretRef = await secret(
        'kestra-password',
        password,
      );
      config.services.redis.passwordSecretRef = await secret(
        'redis-password',
        password,
      );
      config.artifacts.location = join(directory, 'artifacts');
      await mkdir(config.artifacts.location, { mode: 0o700 });
      const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const jwk = {
        ...rsa.publicKey.export({ format: 'jwk' }),
        kid: 'synthetic-key',
        alg: 'RS256',
        use: 'sig',
      };
      const codes = new Map();
      let subject = 'administrator',
        invalidNonce = false,
        invalidAudience = false,
        invalidIssuer = false;
      const issuerPort = await freePort();
      const issuer = `https://host.docker.internal:${issuerPort}`;
      issuerServer = https
        .createServer({ cert: ca, key: tlsKey }, async (req, res) => {
          const url = new URL(req.url, issuer);
          const json = (body, status = 200) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          if (url.pathname === '/.well-known/openid-configuration')
            return json({
              issuer,
              authorization_endpoint: clientReview
                ? `https://127.0.0.1:${issuerPort}/authorize`
                : `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              jwks_uri: `${issuer}/jwks`,
              response_types_supported: ['code'],
              subject_types_supported: ['public'],
              id_token_signing_alg_values_supported: ['RS256'],
              token_endpoint_auth_methods_supported: ['client_secret_post'],
              code_challenge_methods_supported: ['S256'],
            });
          if (url.pathname === '/jwks') return json({ keys: [jwk] });
          if (url.pathname === '/authorize') {
            assert.equal(url.searchParams.get('scope'), 'openid profile email');
            assert.equal(
              url.searchParams.get('redirect_uri'),
              `${publicOrigin}/api/auth/callback`,
            );
            assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
            let selectedSubject = subject;
            if (clientReview) {
              const selected = url.searchParams.get('review_identity');
              if (selected === null) {
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                  'cache-control': 'no-store',
                  'referrer-policy': 'no-referrer',
                  'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${publicOrigin}; frame-ancestors 'none'; base-uri 'none'`,
                });
                return res.end(await reviewIdentityPage(url.searchParams));
              }
              if (!reviewIdentities.has(selected))
                return json({ error: 'invalid_review_identity' }, 400);
              selectedSubject = selected;
            }
            const code = randomUUID();
            evidenceSecurity.register('authorization-code', code);
            evidenceSecurity.register(
              'authorization-state',
              url.searchParams.get('state'),
            );
            evidenceSecurity.register(
              'identity-nonce',
              url.searchParams.get('nonce'),
            );
            evidenceSecurity.register(
              'pkce-challenge',
              url.searchParams.get('code_challenge'),
            );
            codes.set(code, {
              nonce: url.searchParams.get('nonce'),
              challenge: url.searchParams.get('code_challenge'),
              subject: selectedSubject,
            });
            const callback = new URL(`${publicOrigin}/api/auth/callback`);
            callback.searchParams.set('code', code);
            callback.searchParams.set('state', url.searchParams.get('state'));
            res.writeHead(303, { location: callback.href });
            return res.end();
          }
          if (url.pathname === '/token') {
            let body = '';
            for await (const bytes of req) body += bytes;
            const form = new URLSearchParams(body);
            const grant = codes.get(form.get('code'));
            codes.delete(form.get('code'));
            if (
              !grant ||
              form.get('client_secret') !== oidcPassword ||
              form.get('client_id') !== 'synthetic-client' ||
              form.get('redirect_uri') !==
                `${publicOrigin}/api/auth/callback` ||
              createHash('sha256')
                .update(form.get('code_verifier') ?? '')
                .digest('base64url') !== grant.challenge
            )
              return json({ error: 'invalid_grant' }, 400);
            const encoded = (value) =>
              Buffer.from(JSON.stringify(value)).toString('base64url');
            const input = `${encoded({ alg: 'RS256', kid: jwk.kid })}.${encoded(
              {
                iss: invalidIssuer ? 'https://invalid.example' : issuer,
                aud: invalidAudience ? 'wrong-client' : 'synthetic-client',
                sub: grant.subject,
                // The review administrator signs in as the delegated email of the run, so the
                // session carries the Drive subject of the mock or the synthetic fixture.
                ...(clientReview
                  ? {
                      name: reviewIdentities.get(grant.subject),
                      ...(grant.subject === 'administrator'
                        ? {
                            email:
                              mock?.adminEmail ??
                              'administrator@fixture.invalid',
                            email_verified: true,
                          }
                        : {}),
                    }
                  : {}),
                nonce: invalidNonce ? 'wrong' : grant.nonce,
                iat: Math.floor(Date.now() / 1000),
                exp: Math.floor(Date.now() / 1000) + 300,
              },
            )}`;
            const idToken = `${input}.${sign('RSA-SHA256', Buffer.from(input), rsa.privateKey).toString('base64url')}`;
            evidenceSecurity.register('identity-token', idToken);
            return json({
              access_token: 'synthetic-access-token',
              token_type: 'Bearer',
              expires_in: 300,
              id_token: idToken,
            });
          }
          return json({ error: 'not_found' }, 404);
        })
        .listen(issuerPort, '0.0.0.0');
      await once(issuerServer, 'listening');
      config.applicationAuth = {
        issuer,
        clientId: 'synthetic-client',
        clientSecretRef: await secret('oidc-secret', password),
        publicOrigin,
        // The interactive review commands keep the product session lengths
        // (deployment/src/lib/deployment.ts). Automated runs keep short
        // sessions, so their expiry checks finish quickly.
        ...reviewSessionKeys({ clientReview, mockIntegration }),
      };
      const redisConfig = join(directory, 'redis.conf');
      const redisOperatorPassword = randomUUID();
      evidenceSecurity.register(
        'redis-operator-password',
        redisOperatorPassword,
      );
      await writeFile(
        redisConfig,
        renderRedis(config, Buffer.from(password)).replace(
          'dir /data',
          'dir /tmp',
        ) +
          `user qualification-operator on #${createHash('sha256').update(redisOperatorPassword).digest('hex')} -@all +acl|setuser\n`,
      );
      docker(
        'run',
        '-d',
        '--name',
        names[1],
        '--network',
        network,
        '-v',
        `${redisConfig}:/tmp/redis.conf:ro`,
        '-p',
        '127.0.0.1::6379',
        ...(readGate ? ['--tmpfs', '/data'] : []),
        redisImage,
        'redis-server',
        '/tmp/redis.conf',
      );
      const redisPort = Number(
        docker('port', names[1], '6379/tcp').split(':').at(-1),
      );
      config.services.redis.endpoint.url = `redis://${names[1]}:6379`;
      redis = createClient({ url: `redis://127.0.0.1:${redisPort}`, password });
      redis.on('error', () => undefined);
      await redis.connect();
      const setRedisUser = (user, ...rules) => {
        assert.equal(
          docker(
            'exec',
            '-e',
            `REDISCLI_AUTH=${redisOperatorPassword}`,
            names[1],
            'redis-cli',
            '--user',
            'qualification-operator',
            'ACL',
            'SETUSER',
            user,
            ...rules,
          ),
          'OK',
        );
      };
      const configureRedisAccess = (...rules) =>
        setRedisUser('default', ...rules);
      /**
       * Run `read` with the Redis user `password-search`. This user reads each key and each command,
       * and it writes nothing. `read` gets a function that makes one client of this user. The user
       * has no right after `read` ends.
       */
      const readRedis = async (read) => {
        const user = 'password-search';
        const readerPassword = randomUUID();
        setRedisUser(
          ...[user, 'reset', 'on', '%R~*'],
          `#${createHash('sha256').update(readerPassword).digest('hex')}`,
          ...['+scan', '+type', '+monitor', '+get', '+lrange', '+smembers'],
          ...['+zrange', '+hgetall', '+xrange'],
        );
        try {
          return await read(() =>
            redis.duplicate({
              // Without this line the client keeps the credentials of the application user.
              credentialsProvider: undefined,
              ...{ username: user, password: readerPassword },
              // A second connection does not show what the first one missed.
              socket: { reconnectStrategy: false },
            }),
          );
        } finally {
          setRedisUser(user, 'reset');
        }
      };
      const nodeImage = (
        await readFile('deployment/images/api.Dockerfile', 'utf8')
      ).match(/^FROM (node:\S+)/m)[1];
      // The mock serves every Google hostname on the harness network. It must be
      // ready before the worker and the api start.
      const mock = mockReview
        ? await startAdminSdkMock({
            docker,
            directory,
            network,
            names,
            nodeImage,
            ...mockReviewSettings(),
            scenario,
            groupRoles: mockIntegration,
          })
        : null;
      mockWatch = mock?.watch ?? null;
      // The mock serves every Google call. An exit stops startup: the guard
      // prints the container log at detection and fails every later step.
      mockExit = mockWatch ? startMockExitGuard({ watch: mockWatch }) : null;
      /** Run one startup step. A mock exit fails it and every later step. */
      const startup = (run) => (mockExit ? mockExit.step(run) : run());
      // The check loads its modules in its own mode only.
      const scale = readGate
        ? await (
            await import('./scale-app-check.mjs')
          ).startScaleStack({
            ...{ docker, directory, network, names, nodeImage },
            live: readGate.live,
          })
        : null;
      const googleCa = mock?.ca ?? scale?.gate.ca;
      // One PEM bundle holds the review TLS certificate and the CA of the mock or of the gate.
      const trustBundle = googleCa
        ? join(directory, 'client-review-ca.pem')
        : cert;
      if (googleCa)
        await startup(async () =>
          writeFile(
            trustBundle,
            `${await readFile(cert, 'utf8')}\n${googleCa}\n`,
            {
              mode: 0o600,
            },
          ),
        );
      const kestraFixture = await startup(() =>
        startKestraFixture({
          docker,
          directory,
          network,
          names,
          config,
          secret,
          password,
          nodeImage,
          workerImage: packaged ? applicationImages.worker : undefined,
          ...(googleCa
            ? { inProcessGoogle: false, extraCaCerts: trustBundle }
            : {}),
          ...(scale ? { googleHosts: scale.gate.hosts } : {}),
          ...(mockExit ? { stopped: () => mockExit.exited() } : {}),
        }),
      );
      const configPath = join(directory, 'profile.json');
      await startup(() => writeFile(configPath, JSON.stringify(config)));
      const initialize = {
        action: 'initialize',
        issuer,
        subject: 'administrator',
        displayName: 'Synthetic administrator',
      };
      const operatorPath = join(directory, 'operator.json');
      const operatorRequestPath = join(directory, 'access-request.json');
      await writeFile(
        operatorPath,
        JSON.stringify({
          migrationRole: 'cc-migrator',
          migrationPasswordSecretRef: await secret(
            'migration-password',
            password,
          ),
        }),
        { mode: 0o600 },
      );
      const callOperator = async (payload) => {
        await writeFile(operatorRequestPath, JSON.stringify(payload), {
          mode: 0o600,
        });
        const result = JSON.parse(
          docker(
            'run',
            '--rm',
            '--network',
            network,
            '--user',
            `${process.getuid()}:${process.getgid()}`,
            '--workdir',
            '/app',
            ...(packaged ? [] : ['-v', `${process.cwd()}:/app:ro`]),
            '-v',
            `${directory}:${directory}:ro`,
            '-v',
            `${secretRoot}:/run/secrets:ro`,
            packaged ? applicationImages.api : nodeImage,
            'node',
            'deployment/bootstrap/application-access-cli.mjs',
            configPath,
            operatorPath,
            operatorRequestPath,
          ),
        );
        evidenceSecurity.register('pairing-code', result.code);
        return result;
      };
      const bootstrapCredential = generateBootstrapCredential();
      evidenceSecurity.register('operator-credential', bootstrapCredential);
      evidenceSecurity.register(
        'operator-authorization',
        `operator:${bootstrapCredential}`,
      );
      await startup(() => initializeBootstrap(migrator, bootstrapCredential));
      let output = '';
      // Start one API process on one host port. A daemon bind conflict is an
      // answer of its own: the caller starts the API again on a new port.
      const startApiAttempt = async (listenPort) => {
        const name = `cc-phase2-api-${id}-${children.length}`;
        names.push(name);
        const outputStart = output.length;
        const image = (
          await readFile('deployment/images/api.Dockerfile', 'utf8')
        ).match(/^FROM (node:\S+)/m)[1];
        const child = spawn(
          'docker',
          labelled(card, [
            'run',
            '--rm',
            '--name',
            name,
            '--network',
            network,
            '-p',
            `127.0.0.1:${listenPort}:${listenPort}`,
            '--add-host',
            'host.docker.internal:host-gateway',
            ...(scale?.gate.hosts ?? []),
            '--user',
            `${process.getuid()}:${process.getgid()}`,
            '--workdir',
            '/app',
            ...(packaged ? [] : ['-v', `${process.cwd()}:/app:ro`]),
            '-v',
            `${directory}:${directory}`,
            '-v',
            `${secretRoot}:/run/secrets:ro`,
            '-e',
            'NODE_ENV=test',
            ...(clientReview ? ['-e', 'CC_BUILD_ID=client-review'] : []),
            '-e',
            `PORT=${listenPort}`,
            '-e',
            `TLS_CERT_FILE=${cert}`,
            '-e',
            `TLS_KEY_FILE=${privateKey}`,
            '-e',
            `CC_CONFIG_FILE=${configPath}`,
            '-e',
            `NODE_EXTRA_CA_CERTS=${trustBundle}`,
            packaged ? applicationImages.api : image,
            'node',
            ...(applicationPhase === 3 && !googleCa
              ? ['--require', join(directory, 'google-connection-preload.cjs')]
              : []),
            packaged ? 'main.js' : 'dist/api/main.js',
          ]),
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        children.push(child);
        child.stdout.on('data', (bytes) => {
          output += bytes;
        });
        child.stderr.on('data', (bytes) => {
          output += bytes;
        });
        let lastProbe;
        for (let attempt = 0; attempt < 100; attempt++) {
          if (child.exitCode !== null) {
            const attemptOutput = output.slice(outputStart);
            // The daemon refused the host port, which another process holds.
            // A new port starts the API; every other exit keeps its failure.
            if (isBindConflict(attemptOutput))
              return { bindConflict: true, port: listenPort };
            assert.fail(`API exited: ${output}`);
          }
          try {
            const result = await request(
              `https://127.0.0.1:${listenPort}/health/live`,
              { ca },
            );
            lastProbe = result;
            if (result.status === 200) return { child };
          } catch (error) {
            lastProbe = { code: error.code, message: error.message };
          }
          await delay(100);
        }
        assert.fail(
          `API probe failed: ${JSON.stringify(lastProbe)}. Output: ${output}`,
        );
      };
      /**
       * Start the API and recover a host port that another process takes
       * between the choice and the publish. `onPortChange` receives the port
       * that the daemon accepted, so a caller can point a dependent origin at
       * it. A restart keeps its port, because the edge server of the run
       * already names it; the retry still covers a conflict there.
       */
      const startApi = async (listenPort = apiPort, onPortChange) => {
        const started = await startWithPortRecovery({
          port: listenPort,
          start: (port) => startApiAttempt(port),
        });
        if (started.conflicts.length) {
          console.log(
            `API host port taken: ${started.conflicts
              .map(({ port }) => port)
              .join(', ')}; started on ${started.port}.`,
          );
          onPortChange?.(started.port);
        }
        return started.child;
      };
      // Stop one API process before a restart. The wait is bounded: a process
      // that ignores SIGTERM gets SIGKILL after the grace period, and a
      // process that still does not end is reported instead of holding the
      // run.
      const stopApiProcess = async (child, label) => {
        const stopped = await stopChild(child, { label });
        assert.ok(
          stopped.stopped,
          `${label} did not stop within the restart bound.`,
        );
      };
      lifecycle.enter('start the API');
      let api = await startup(() =>
        startApi(apiPort, (port) => {
          apiPort = port;
          apiOrigin = `https://127.0.0.1:${apiPort}`;
        }),
      );
      lifecycle.enter('start the frontend');
      const frontendPort = await freePort();
      const frontendName = `cc-phase2-frontend-${id}`;
      names.push(frontendName);
      const image = (
        await readFile('deployment/images/frontend.Dockerfile', 'utf8')
      ).match(/^FROM (node:\S+)/m)[1];
      await startup(async () => {
        docker(
          'run',
          '-d',
          '--name',
          frontendName,
          '--network',
          network,
          '-p',
          `127.0.0.1:${frontendPort}:8080`,
          ...(packaged
            ? []
            : [
                '-v',
                `${process.cwd()}/dist/frontend/browser:/app/browser:ro`,
                '-v',
                `${process.cwd()}/deployment/images/frontend-server.mjs:/app/server.mjs:ro`,
              ]),
          packaged ? applicationImages.frontend : image,
          'node',
          '/app/server.mjs',
        );
        for (let attempt = 0; attempt < 100; attempt++) {
          // A stopped mock ends the run. The loop must not hold the process.
          if (mockExit?.exited()) break;
          try {
            if (
              (await fetch(`http://127.0.0.1:${frontendPort}/health/live`)).ok
            )
              break;
          } catch {
            /* Await the frontend listener. */
          }
          await delay(100);
        }
      });
      const edgeConfig = structuredClone(config);
      edgeConfig.services.frontend.endpoint.url = `http://127.0.0.1:${frontendPort}`;
      edgeConfig.services.api.endpoint = {
        url: apiOrigin,
        tls: {
          mode: 'private-ca',
          caSecretRef: { provider: 'file', path: '/run/secrets/synthetic-ca' },
        },
      };
      edgeConfig.services.api.serverTls = {
        certificateSecretRef: {
          provider: 'file',
          path: '/run/secrets/synthetic-certificate',
        },
        privateKeySecretRef: {
          provider: 'file',
          path: '/run/secrets/synthetic-private-key',
        },
      };
      lifecycle.enter('start the edge server');
      edgeServer = await startup(() =>
        createBootstrapEdge({
          config: edgeConfig,
          verify: async () => false,
          resolveSecret: async (ref) =>
            ref.path.endsWith('private-key') ? tlsKey : ca,
        }),
      );
      await startup(
        () =>
          new Promise((resolve) =>
            edgeServer.listen(edgePort, '127.0.0.1', resolve),
          ),
      );
      if (clientReview) {
        const administrator = await startup(() =>
          callOperator({
            action: 'initialize',
            issuer,
            subject: 'administrator',
            displayName: 'Review administrator',
          }),
        );
        await startup(() =>
          callOperator({
            action: 'confirm-platform-administrator',
            principalId: administrator.principalId,
            expectedVersion: 1,
            confirmation: 'grant-platform-administrator',
          }),
        );
        if (scale) {
          // The supervisor removes the stack when this process ends without its teardown.
          await startReviewSupervisor({ directory, names, network });
          const { status, differences } = await scale.check({
            ...{ request, ca, redis, network, origin: publicOrigin },
            containers: {
              api: api.spawnargs[api.spawnargs.indexOf('--name') + 1],
              worker: kestraFixture.workerName,
            },
          });
          assert.equal(status, 'passed', differences.join('\n'));
          return;
        }
        // The scenario of S1 design section 3.12 runs after the review
        // administrator exists: both full syncs, the OrgUnit hierarchy refresh,
        // the seed, and two sign-ins.
        const scenarioRun =
          scenario === 'ou-access'
            ? await startup(() =>
                prepareOuAccessReview({
                  request,
                  ca,
                  publicOrigin,
                  issuer,
                  mock,
                  network,
                  directory,
                  configPath,
                  operatorPath,
                  secretRoot,
                  docker,
                  nodeImage,
                }),
              )
            : null;
        const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const sampleKeyPath = mock
          ? mock.keyFile
          : join(directory, 'sample-google-service-account.json');
        if (!mock)
          await writeFile(
            sampleKeyPath,
            JSON.stringify(
              {
                type: 'service_account',
                client_id: '123456789',
                client_email: 'fixture@project.iam.gserviceaccount.com',
                private_key_id: 'client-review-only',
                private_key: key.privateKey.export({
                  type: 'pkcs8',
                  format: 'pem',
                }),
                token_uri: 'https://oauth2.googleapis.com/token',
              },
              null,
              2,
            ),
            { mode: 0o600 },
          );
        // The banner below announces a review environment that serves every
        // Google call from the mock. It never prints after a mock exit.
        mockExit?.check();
        await mkdir('dist/client-review', { recursive: true });
        await writeFile(
          'dist/client-review/runtime.json',
          JSON.stringify(
            {
              url: publicOrigin,
              sampleKeyPath,
              delegatedEmail: mock
                ? mock.adminEmail
                : 'administrator@fixture.invalid',
              googleServices: mock ? 'admin-sdk-mock' : 'synthetic',
              data: 'disposable',
              ...(scenarioRun ? { scenario } : {}),
              ...(mock
                ? {
                    googleBackend: `admin-sdk-mock ${mock.version}`,
                    tier: mock.tier,
                    deviceCount: mock.deviceCount,
                    customerId: mock.customerId,
                    controlUrl: mock.controlUrl,
                    googlePort: mock.googlePort,
                    caFile: mock.caFile,
                  }
                : {}),
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        process.stdout.write(`\nClient review: ${publicOrigin}\n`);
        if (scenarioRun) {
          process.stdout.write(`Review scenario: ${scenario}\n`);
          for (const person of scenarioRun.seed.people) {
            const assignment = scenarioRun.seed.assignments.find(
              (entry) => entry.principalId === person.principalId,
            );
            const counted = scenarioRun.seed.counts.find(
              (entry) => entry.principalId === person.principalId,
            );
            assert.ok(assignment, 'The seed answer names no assignment.');
            assert.ok(counted, 'The seed answer names no device count.');
            process.stdout.write(
              `Review person: ${person.displayName}, ${assignment.role}, ${assignment.collection}, ${counted.devices} devices\n`,
            );
          }
          process.stdout.write(
            `Review seed: ${JSON.stringify(scenarioRun.seed)}\n`,
          );
          for (const read of scenarioRun.sessions)
            process.stdout.write(`Review session: ${JSON.stringify(read)}\n`);
        }
        if (mock) {
          process.stdout.write(
            `Google backend: admin-sdk-mock ${mock.version}, tier ${mock.tier}, ${mock.deviceCount} devices\n`,
          );
          process.stdout.write(`Google customer: ${mock.customerId}\n`);
          process.stdout.write(`Delegated admin email: ${mock.adminEmail}\n`);
          process.stdout.write(
            `Mock service-account file to import: ${mock.keyFile}\n`,
          );
          process.stdout.write(`Mock control URL: ${mock.controlUrl}\n`);
          process.stdout.write(`Mock Google port: ${mock.googlePort}\n`);
          process.stdout.write(`Mock CA file: ${mock.caFile}\n`);
          process.stdout.write(
            'Every Google call goes to the local mock. Do not upload real credentials.\n',
          );
        } else {
          process.stdout.write(
            'Google sign-in and Workspace responses are synthetic. Do not upload real credentials.\n',
          );
          process.stdout.write(
            `Sample service-account file: ${sampleKeyPath}\n`,
          );
          process.stdout.write(
            'Delegated email: administrator@fixture.invalid\n',
          );
        }
        process.stdout.write(
          'Stop this command to remove the disposable review environment.\n',
        );
        if (mockIntegration) {
          for (const check of await qualifyAdminSdkMockIntegration({
            mock,
            watch: mock.watch,
            request,
            ca,
            publicOrigin,
            redis,
            customer: mock.customerId,
            migrator,
            artifactsRoot: config.artifacts.location,
            kestra: kestraFixture,
            docker,
            // Q1b scope item 1: replace the API container through startApi. `kill` ends the
            // process at once, as a crash does. Otherwise it first answers each open request.
            restartApi: async ({ kill = false } = {}) => {
              if (kill)
                docker(
                  'kill',
                  api.spawnargs[api.spawnargs.indexOf('--name') + 1],
                );
              await stopApiProcess(api, 'the API process');
              api = await startApi();
            },
            restartWorker: kestraFixture.restartWorker,
            redisName: names[1],
            connectRedis: () => redis.duplicate(),
            // Q1b scope item 11: a Redis restart can change the published port.
            restartRedis: async () => {
              redis.destroy();
              docker('stop', names[1]);
              docker('start', names[1]);
              const port = Number(
                docker('port', names[1], '6379/tcp').split(':').at(-1),
              );
              assert.ok(Number.isInteger(port) && port > 0);
              console.log(
                `Redis fixture published port changed after restart: ${port !== redisPort}`,
              );
              redis = createClient({
                url: `redis://127.0.0.1:${port}`,
                password,
              });
              redis.on('error', () => undefined);
              await Promise.race([
                redis.connect(),
                delay(15000).then(() => {
                  throw new Error('Redis did not recover after restart');
                }),
              ]);
              assert.equal(await redis.ping(), 'PONG');
              return redis;
            },
            baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
              encoding: 'utf8',
            }).trim(),
            groupRoleUserIds: MOCK_GROUP_ROLE_USER_IDS,
            runDirectory: directory,
            // The API container gets a new name at each start.
            containers: () => ({
              database: names[0],
              redis: names[1],
              api: api.spawnargs[api.spawnargs.indexOf('--name') + 1],
              worker: kestraFixture.workerName,
              kestra: kestraFixture.kestraName,
              frontend: frontendName,
            }),
            // The lines of each API process of this run, also of one that ended.
            apiLog: () => output,
            readRedis,
          }))
            process.stdout.write(`${check}\n`);
          // The page budget of design section 5.11. The parent run seeds bare records.
          if (process.env.CC_P3_PAGE_BENCHMARK === '1') {
            const record = await measureP3PageLatency({
              request,
              ca,
              publicOrigin,
              migrator,
              redis,
            });
            process.stdout.write(
              `p3 page benchmark record: ${JSON.stringify(record)}\n`,
            );
          }
          return;
        }
        // The EK-Q0 timing run of the shared entity kit. Without a review scenario it
        // records the seven operations of both entity grids. The S1 grid page pass then
        // times one scoped identity against one generated school subtree (S1 design
        // section 5). With the ou-access scenario it times the seeded grid page only.
        if (entityKitTiming) {
          const timingSession = { cookie: null, csrfToken: null };
          const timingCall = (path, options = {}) =>
            request(`${publicOrigin}${path}`, {
              ca,
              cookie: timingSession.cookie,
              ...options,
              headers: {
                origin: publicOrigin,
                'x-csrf-token': timingSession.csrfToken,
                ...options.headers,
              },
            });
          const timingSignIn = async (identity) => {
            const start = await request(`${publicOrigin}/api/auth/login`, {
              ca,
            });
            assert.equal(start.status, 303, start.text);
            const cookie = start.headers['set-cookie'][0].split(';')[0];
            const authorize = new URL(start.headers.location);
            authorize.searchParams.set('review_identity', identity);
            const granted = await request(authorize, { ca });
            assert.equal(granted.status, 303, granted.text);
            const finish = await request(new URL(granted.headers.location), {
              ca,
              cookie,
            });
            assert.equal(finish.status, 303, finish.text);
            const sessionCookie = finish.headers['set-cookie']
              ?.find((entry) => entry.startsWith('__Host-cc-session='))
              ?.split(';')[0];
            assert.ok(sessionCookie, 'The review sign-in returned no session.');
            const active = JSON.parse(
              (
                await request(`${publicOrigin}/api/auth/session`, {
                  ca,
                  cookie: sessionCookie,
                })
              ).text,
            );
            timingSession.cookie = sessionCookie;
            timingSession.csrfToken = active.csrfToken;
          };
          if (scenario !== 'ou-access') {
            const record = await measureEntityKitTiming({
              request,
              ca,
              publicOrigin,
              redis,
              mock,
            });
            process.stdout.write(
              `entity kit timing record: ${JSON.stringify(record)}\n`,
            );
            // Choose one generated subtree: the most devices within a quarter of the
            // domain, ties by path. The seed scopes `tech-lee` to it.
            await timingSignIn('administrator');
            // The full device and user syncs no longer write cc.org_units. The
            // orgUnitSync job writes it, so refresh the hierarchy before the seed.
            await refreshOrgUnitHierarchy(timingCall);
            const unitsAnswer = await timingCall('/api/devices/org-units');
            assert.equal(unitsAnswer.status, 200, unitsAnswer.text);
            const units = JSON.parse(unitsAnswer.text).orgUnits;
            assert.ok(
              Array.isArray(units),
              'The org-units answer lists no rows.',
            );
            const subtree = (path) =>
              units
                .filter(
                  (unit) =>
                    path === '/' ||
                    unit.path === path ||
                    unit.path.startsWith(`${path}/`),
                )
                .reduce((sum, unit) => sum + unit.devices, 0);
            const total = subtree('/');
            assert.ok(total > 0, 'The org-units answer counts no devices.');
            const chosen = units
              .map((unit) => ({ path: unit.path, devices: subtree(unit.path) }))
              .filter((unit) => unit.devices <= total / 4)
              .sort(
                (left, right) =>
                  right.devices - left.devices ||
                  (left.path < right.path
                    ? -1
                    : left.path > right.path
                      ? 1
                      : 0),
              )[0];
            assert.ok(chosen, 'No unit subtree fits the timing quarter.');
            const mockAddress = docker(
              'inspect',
              '-f',
              `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
              mock.name,
            ).trim();
            assert.match(mockAddress, /^\d+\.\d+\.\d+\.\d+$/);
            process.stdout.write(
              `grid page timing unit: ${chosen.path} with ${chosen.devices} devices\n`,
            );
            const seed = JSON.parse(
              docker(
                'run',
                '--rm',
                '--network',
                network,
                // The control API accepts its own name only, and the scenario alias does
                // not exist here, so the seed reaches the mock under that name.
                '--add-host',
                `admin-sdk-mock:${mockAddress}`,
                '--user',
                `${process.getuid()}:${process.getgid()}`,
                '--workdir',
                '/app',
                '-v',
                `${process.cwd()}:/app:ro`,
                '-v',
                `${directory}:${directory}:ro`,
                '-v',
                `${secretRoot}:/run/secrets:ro`,
                nodeImage,
                'node',
                'deployment/operations/seed-access.mjs',
                configPath,
                operatorPath,
                '--mock-control',
                'http://admin-sdk-mock:8080',
                '--issuer',
                issuer,
                '--subject',
                'tech-lee',
                '--collection-path',
                chosen.path,
              ),
            );
            process.stdout.write(
              `grid page timing seed: ${JSON.stringify(seed.counts)}\n`,
            );
          }
          const gridRecords = {};
          for (const identity of ['administrator', 'tech-lee']) {
            const record = await measureGridPageTiming({
              request,
              ca,
              publicOrigin,
              identity,
              redis,
            });
            gridRecords[identity] = record;
            process.stdout.write(
              `grid page timing record ${identity}: ${JSON.stringify(record)}\n`,
            );
          }
          // The export pass follows every grid pass of the run, so no export run loads a grid
          // sample. Each identity exports the device matching count of its own grid pass.
          for (const identity of ['administrator', 'tech-lee']) {
            const record = await measureExportTiming({
              request,
              ca,
              publicOrigin,
              identity,
              expectedRows: gridRecords[identity].entities.devices,
            });
            process.stdout.write(
              `export timing record ${identity}: ${JSON.stringify(record)}\n`,
            );
          }
          // The feed timing of S1 design section 5 runs after the grid page pass in both
          // review branches: the open and one batch delivery of both feeds for both
          // identities. The scoped by-ids answer names the inside IDs of each batch.
          await timingSignIn('administrator');
          const feedSync = await timingCall('/api/devices/sync');
          assert.equal(feedSync.status, 200, feedSync.text);
          const feedRecords = await measureFeedTiming({
            request,
            ca,
            publicOrigin,
            redis,
            customerId: JSON.parse(feedSync.text).sync.customerId,
            identities: ['administrator', 'tech-lee'],
          });
          for (const record of feedRecords)
            process.stdout.write(
              `feed timing record ${record.identity}: ${JSON.stringify(record)}\n`,
            );
          // The scoped passes of S1 design section 5 belong to the medium branch only. The
          // `ou-access` branch keeps its own passes and its own order.
          if (scenario !== 'ou-access') {
            // The scoped reads: by-ids with the inside and the outside IDs, the two OU
            // lists, the two Fleet Status counts, and the selection change and resolve,
            // for each identity.
            const scopedTiming = await import('./entity-kit-timing.mjs');
            for (const identity of ['administrator', 'tech-lee']) {
              const record = await scopedTiming.measureScopedReadTiming({
                request,
                ca,
                publicOrigin,
                identity,
              });
              process.stdout.write(
                `scoped read timing record ${identity}: ${JSON.stringify(record)}\n`,
              );
            }
            // The scoped stream of EC12: one batch at 20 and at 100 open scoped
            // sessions, each reader with its own session.
            const streamRecord = await scopedTiming.measureScopedStreamTiming({
              request,
              ca,
              publicOrigin,
              redis,
              customerId: JSON.parse(feedSync.text).sync.customerId,
              identity: 'tech-lee',
            });
            process.stdout.write(
              `scoped stream timing record tech-lee: ${JSON.stringify(streamRecord)}\n`,
            );
            // The access reads at the E4 maxima run last: their new assignments
            // change the scope of the scoped identity (S1 design section 5).
            const accessRecord = await scopedTiming.measureAccessReadTiming({
              request,
              ca,
              publicOrigin,
              scopedIdentity: 'tech-lee',
            });
            process.stdout.write(
              `access read timing record: ${JSON.stringify(accessRecord)}\n`,
            );
          }
          return;
        }
        // A task runner can end this process without its teardown. The
        // supervisor removes the mock environment after this process stops.
        if (mock)
          await startup(() =>
            startReviewSupervisor({ directory, names, network }),
          );
        const stopped = new Promise((resolve) => {
          const ignoreStop = () => undefined;
          const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            process.off('SIGHUP', stop);
            // Teardown must finish after the first stop signal. The task runner
            // and its terminal send further signals while the target ends. The
            // default action would end this process with the environment up.
            process.on('SIGINT', ignoreStop);
            process.on('SIGTERM', ignoreStop);
            process.on('SIGHUP', ignoreStop);
            resolve();
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
          // The task runner closes its terminal when it ends the target.
          process.once('SIGHUP', stop);
        });
        // The review cannot continue against a stopped mock. The guard printed
        // the mock log at detection, and this wait ends the run. The teardown
        // still removes the environment.
        await Promise.race([stopped, ...(mockExit ? [mockExit.failure] : [])]);
        return;
      }
      assert.equal(
        (await request(`${publicOrigin}/api/bootstrap/verify`, { ca })).status,
        404,
      );
      assert.equal(
        (await request(`${publicOrigin}/api/v1/main/flows`, { ca })).status,
        404,
      );
      const login = async ({ wrongState = false } = {}) => {
        const start = await request(`${publicOrigin}/api/auth/login`, { ca });
        assert.equal(start.status, 303, start.text);
        const cookie = start.headers['set-cookie'][0].split(';')[0];
        assert.match(start.headers['set-cookie'][0], /Secure/);
        assert.match(start.headers['set-cookie'][0], /HttpOnly/);
        const authorize = await request(start.headers.location, { ca });
        const callback = new URL(authorize.headers.location);
        if (wrongState) callback.searchParams.set('state', 'wrong-state');
        const finish = await request(callback, { ca, cookie });
        return { finish, callback, cookie };
      };
      assert.equal(
        (await request(`${publicOrigin}/api/auth/session`, { ca })).status,
        401,
      );
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      const operatorEnrollment = async (_config, _operator, body) => {
        const response = await request(
          `${publicOrigin}/api/auth/enrollment/operator`,
          {
            ca,
            method: 'POST',
            body,
            headers: {
              authorization: `Basic ${Buffer.from(`operator:${bootstrapCredential}`).toString('base64')}`,
            },
          },
        );
        assert.ok(
          [200, 201].includes(response.status),
          'Protected enrollment request failed.',
        );
        return JSON.parse(response.text);
      };
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/enrollment/operator`, {
            ca,
            method: 'POST',
            body: { action: 'start' },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/enrollment/start`, {
            ca,
            method: 'POST',
            body: { code: 'a'.repeat(64) },
            headers: { origin: 'https://untrusted.example.invalid' },
          })
        ).status,
        403,
      );
      const pairAttempt = (code) =>
        request(`${publicOrigin}/api/auth/enrollment/start`, {
          ca,
          method: 'POST',
          body: { code },
          headers: { origin: publicOrigin },
        });
      const abandoned = await operatorEnrollment(
        config,
        {},
        { action: 'start' },
      );
      await operatorEnrollment(
        config,
        {},
        { action: 'cancel', id: abandoned.id },
      );
      assert.equal((await pairAttempt(abandoned.code)).status, 401);
      const expired = await operatorEnrollment(config, {}, { action: 'start' });
      await redis.expire('cc:auth:enrollment:active', 1);
      await delay(1100);
      assert.equal((await pairAttempt(expired.code)).status, 401);
      const locked = await operatorEnrollment(config, {}, { action: 'start' });
      for (let index = 0; index < 10; index++)
        assert.equal((await pairAttempt('0'.repeat(64))).status, 403);
      assert.equal((await pairAttempt(locked.code)).status, 403);
      await operatorEnrollment(config, {}, { action: 'cancel', id: locked.id });
      const concurrent = await operatorEnrollment(
        config,
        {},
        { action: 'start' },
      );
      const pairs = await Promise.all([
        pairAttempt(concurrent.code),
        pairAttempt(concurrent.code),
      ]);
      assert.equal(pairs.filter((result) => result.status === 201).length, 1);
      const reusedPairing = await pairAttempt(concurrent.code);
      assert.equal(reusedPairing.status, 403);
      assert.equal(
        JSON.parse(reusedPairing.text).code,
        'enrollment-browser-bound',
      );
      assert.equal((await pairAttempt('0'.repeat(64))).status, 403);
      await operatorEnrollment(
        config,
        {},
        { action: 'cancel', id: concurrent.id },
      );
      for (const fault of ['state', 'nonce', 'audience', 'issuer']) {
        await operatorEnrollment(config, {}, { action: 'cancel' });
        const attempt = await operatorEnrollment(
          config,
          {},
          { action: 'start' },
        );
        const paired = await request(
          `${publicOrigin}/api/auth/enrollment/start`,
          {
            ca,
            method: 'POST',
            body: { code: attempt.code },
            headers: { origin: publicOrigin },
          },
        );
        assert.equal(paired.status, 201);
        const cookies = paired.headers['set-cookie']
          .map((value) => value.split(';')[0])
          .join('; ');
        const authorization = await request(JSON.parse(paired.text).url, {
          ca,
        });
        const callback = new URL(authorization.headers.location);
        if (fault === 'state') callback.searchParams.set('state', 'forged');
        invalidNonce = fault === 'nonce';
        invalidAudience = fault === 'audience';
        invalidIssuer = fault === 'issuer';
        const denied = await request(callback, { ca, cookie: cookies });
        invalidNonce = false;
        invalidAudience = false;
        invalidIssuer = false;
        assert.equal(denied.headers.location, '/setup?error=sign-in-failed');
        assert.equal(
          (
            await operatorEnrollment(
              config,
              {},
              { action: 'inspect', id: attempt.id },
            )
          ).status,
          'failed',
        );
        assert.equal(
          (await migrator.query('SELECT id FROM cc.application_principals'))
            .rowCount,
          0,
        );
      }
      const enrollmentOutput = [];
      const enrollmentOptions = {
        config,
        operator: {},
        access: (_operator, payload) => callOperator(payload),
        request: operatorEnrollment,
        output: (line) => enrollmentOutput.push(line),
        privateOutput: (line) => enrollmentOutput.push(line),
        ask: async () => 'yes',
        pause: () => delay(50),
      };
      lifecycle.enter('administrator enrollment');
      let enrollmentRun = enrollAdministrator(enrollmentOptions);
      enrollmentRun.catch(() => undefined);
      let pairingCode = await waitForPairingCode({
        lines: () => enrollmentOutput,
        clock: systemClock,
      });
      assert.ok(
        pairingCode,
        'The installer must display an enrollment pairing code.',
      );
      browser = await chromium.launch({
        args: ['--host-resolver-rules=MAP host.docker.internal 127.0.0.1'],
      });
      const enrollmentContext = await evidenceSecurity.newContext(browser, {
        ignoreHTTPSErrors: true,
      });
      const enrollmentPage = await enrollmentContext.newPage();
      const uploadServer = await startSetupUpload({ publicOrigin, port: 0 });
      evidenceSecurity.register('pairing-code', uploadServer.pairingCode);
      evidenceSecurity.register('pairing-code', pairingCode);
      try {
        await enrollmentPage.goto(uploadServer.origin);
        await auditAccessibility(enrollmentPage, 'google-client-pairing');
        await enrollmentPage.emulateMedia({ colorScheme: 'dark' });
        await enrollmentPage.setViewportSize({ width: 360, height: 720 });
        await auditAccessibility(enrollmentPage, 'google-client-pairing-dark');
        assert.equal(
          await enrollmentPage.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
        );
        await enrollmentPage.emulateMedia({ colorScheme: 'light' });
        await enrollmentPage
          .getByLabel('Installer pairing code')
          .fill(uploadServer.pairingCode);
        await enrollmentPage
          .getByRole('button', { name: 'Connect to installer' })
          .click();
        await expect(
          enrollmentPage.getByLabel('Google Web application client JSON'),
        ).toBeVisible();
        await auditAccessibility(enrollmentPage, 'google-client-import');
        await enrollmentPage
          .getByLabel('Google Web application client JSON')
          .setInputFiles({
            name: 'client.json',
            mimeType: 'application/json',
            buffer: Buffer.from(
              JSON.stringify({
                web: {
                  client_id: '123-test.apps.googleusercontent.com',
                  client_secret: 'synthetic-upload-secret',
                  project_id: 'campus-test',
                  redirect_uris: [`${publicOrigin}/api/auth/callback`],
                },
              }),
            ),
          });
        await enrollmentPage
          .getByRole('button', { name: 'Import Google client' })
          .click();
        await uploadServer.result;
        await uploadServer.close();
        await expect(enrollmentPage.getByRole('status')).toContainText(
          'Client received.',
        );
      } finally {
        await uploadServer.close();
      }
      // The first browser starts pairing, then the operator switches profiles.
      const firstBrowser = await evidenceSecurity.newContext(browser, {
        ignoreHTTPSErrors: true,
      });
      try {
        const firstPage = await firstBrowser.newPage();
        await firstPage.goto(`${publicOrigin}/setup`);
        const firstPairStatus = await firstPage.evaluate(async (code) => {
          const response = await fetch('/api/auth/enrollment/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code }),
          });
          // Drain the response before this fixture switches browser profiles.
          await response.arrayBuffer();
          return response.status;
        }, pairingCode);
        assert.equal(firstPairStatus, 201);
        await enrollmentPage.setViewportSize({ width: 360, height: 1000 });
        await enrollmentPage.emulateMedia({ colorScheme: 'light' });
        await enrollmentPage.goto(`${publicOrigin}/setup`);
        await enrollmentPage
          .getByLabel('Installer pairing code')
          .fill(pairingCode);
        await enrollmentPage
          .getByRole('button', { name: 'Sign in to set up administrator' })
          .click();
        await expect(enrollmentPage.getByRole('alert')).toHaveText(
          'This pairing code has already started sign-in in a browser.',
        );
        await expect(
          enrollmentPage.getByRole('region', {
            name: 'Restart administrator enrollment',
          }),
        ).toBeVisible();
        await expect(enrollmentPage.locator('mat-label')).toHaveCSS(
          'color',
          'rgb(179, 38, 30)',
        );
        await auditAccessibility(
          enrollmentPage,
          'administrator-browser-recovery',
        );
        await evidenceSecurity.screenshot(enrollmentPage, {
          path: `${evidenceDirectory}/administrator-browser-recovery-light.png`,
          fullPage: true,
        });
        await enrollmentPage.emulateMedia({ colorScheme: 'dark' });
        await expect(enrollmentPage.locator('mat-label')).toHaveCSS(
          'color',
          'rgb(242, 139, 130)',
        );
        await auditAccessibility(
          enrollmentPage,
          'administrator-browser-recovery-dark',
        );
        await evidenceSecurity.screenshot(enrollmentPage, {
          path: `${evidenceDirectory}/administrator-browser-recovery-dark.png`,
          fullPage: true,
        });
        await enrollmentPage.setViewportSize({ width: 640, height: 1000 });
        await enrollmentPage.evaluate(() => {
          document.body.style.zoom = '2';
        });
        assert.equal(
          await enrollmentPage.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
        );
        await enrollmentPage.evaluate(() => {
          document.body.style.zoom = '';
        });
        await enrollmentPage.setViewportSize({ width: 360, height: 720 });
        assert.equal(
          (await migrator.query('SELECT id FROM cc.application_principals'))
            .rowCount,
          0,
        );
        await operatorEnrollment(config, {}, { action: 'cancel' });
        await assert.rejects(enrollmentRun);
        const usedCode = pairingCode;
        enrollmentOutput.length = 0;
        enrollmentRun = enrollAdministrator(enrollmentOptions);
        enrollmentRun.catch(() => undefined);
        pairingCode = await waitForPairingCode({
          lines: () => enrollmentOutput,
          previousCode: usedCode,
          clock: systemClock,
        });
        // A failure names what the enrollment printed, without the pairing
        // value itself. The assertion keeps the base comparison.
        const printed = enrollmentOutput
          .slice(-20)
          .map((line) => line.split(': ')[0].slice(0, 120));
        assert.ok(
          pairingCode && pairingCode !== usedCode,
          `The enrollment printed no new pairing code within ${pairingCodeWaitMs} ms. Lines in its output: ${JSON.stringify(printed)}.`,
        );
        evidenceSecurity.register('pairing-code', pairingCode);
        assert.equal((await pairAttempt(usedCode)).status, 403);
        await expect(
          enrollmentPage.getByLabel('Installer pairing code'),
        ).toHaveValue('');
      } finally {
        await evidenceSecurity.close(firstBrowser);
      }
      await enrollmentPage.emulateMedia({ colorScheme: 'light' });
      await enrollmentPage.goto(`${publicOrigin}/setup`);
      await auditAccessibility(enrollmentPage, 'administrator-enrollment');
      await enrollmentPage.emulateMedia({ colorScheme: 'dark' });
      await expect(enrollmentPage.locator('mat-label')).toHaveCSS(
        'color',
        'rgb(154, 160, 166)',
      );
      await auditAccessibility(enrollmentPage, 'administrator-enrollment-dark');
      assert.equal(
        await enrollmentPage.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await enrollmentPage.emulateMedia({ colorScheme: 'light' });
      await enrollmentPage
        .getByLabel('Installer pairing code')
        .fill(pairingCode);
      await enrollmentPage.keyboard.press('Tab');
      await expect(
        enrollmentPage.getByRole('button', {
          name: 'Sign in to set up administrator',
        }),
      ).toBeFocused();
      await enrollmentPage.keyboard.press('Enter');
      const enrolled = await enrollmentRun;
      const principalId = enrolled.principalId;
      assert.equal(enrolled.status, 'enrolled');
      await expect(
        enrollmentPage.getByText(
          'Your administrator account is ready. Sign in to open Campus Commander.',
        ),
      ).toBeVisible();
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/enrollment/start`, {
            ca,
            method: 'POST',
            body: { code: pairingCode },
            headers: { origin: publicOrigin },
          })
        ).status,
        409,
      );
      const resumed = await enrollAdministrator({
        config,
        operator: {},
        access: (_operator, payload) => callOperator(payload),
        request: () =>
          assert.fail('Completed enrollment must not create another attempt.'),
        output: () => undefined,
      });
      assert.equal(resumed.status, 'already-enrolled');
      await evidenceSecurity.close(browser);
      browser = undefined;
      const inspected = await callOperator({ action: 'inspect' });
      assert.equal(inspected.principals[0].id, principalId);
      assert.equal(inspected.principals[0].permission_version, 1);
      await assert.rejects(
        callOperator({
          ...initialize,
          issuer: 'https://untrusted.example.invalid',
        }),
      );
      await assert.rejects(
        changeApplicationAccess(migrator, initialize, issuer),
        /already exists/,
      );
      await assert.rejects(
        changeApplicationAccess(
          runtime,
          { action: 'revoke', principalId, expectedVersion: 1 },
          issuer,
        ),
        /permission denied/,
      );
      const valid = await login();
      assert.equal(valid.finish.headers.location, '/', valid.finish.text);
      const sessionCookie = valid.finish.headers['set-cookie']
        .find((entry) => entry.startsWith('__Host-cc-session='))
        .split(';')[0];
      const session = JSON.parse(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: sessionCookie,
          })
        ).text,
      );
      assert.equal(session.identity.id, principalId);
      assert.deepEqual(session.identity.grants, []);
      assert.ok(Number.isInteger(session.identity.permissionVersion));
      assert.equal(
        JSON.parse(
          (await request(`${publicOrigin}/api/application`, { ca })).text,
        ).phase,
        applicationPhase,
      );
      if (applicationPhase === 3)
        await qualifyPhase3RouteSecurity({
          request,
          publicOrigin,
          ca,
          cookie: sessionCookie,
          csrfToken: session.csrfToken,
          actorId: principalId,
          observer: migrator,
          evidenceDirectory,
        });
      await migrator.query(
        `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,'customer:read','{"kind":"platform"}'::jsonb)`,
        [principalId],
      );
      const grantedSession = await request(`${publicOrigin}/api/auth/session`, {
        ca,
        cookie: sessionCookie,
      });
      assert.equal(grantedSession.status, 200);
      assert.deepEqual(
        JSON.parse(grantedSession.text).identity.grants,
        applicationPhase === 3
          ? [{ action: 'customer:read', scope: { kind: 'platform' } }]
          : [],
      );
      await migrator.query(
        'DELETE FROM cc.application_grants WHERE principal_id=$1',
        [principalId],
      );
      await migrator.query(
        "UPDATE cc.application_principals SET permissions=ARRAY['identity:read'] WHERE id=$1",
        [principalId],
      );
      assert.equal(
        (
          await request(`${publicOrigin}/api/diagnostics`, {
            ca,
            cookie: sessionCookie,
          })
        ).status,
        403,
      );
      for (const operation of ['postgresql', 'redis', 'kestra', 'artifacts']) {
        assert.equal(
          (
            await request(`${publicOrigin}/api/diagnostics/${operation}`, {
              ca,
              cookie: sessionCookie,
              method: 'POST',
              body: {},
              headers: {
                origin: publicOrigin,
                'x-csrf-token': session.csrfToken,
              },
            })
          ).status,
          403,
          `Deny the ${operation} operation without execution permission.`,
        );
      }
      await migrator.query(
        "UPDATE cc.application_principals SET permissions=ARRAY['identity:read','diagnostics:read','diagnostics:run'] WHERE id=$1",
        [principalId],
      );
      for (const cookie of [
        `${sessionCookie}; ${sessionCookie}`,
        '__Host-cc-session=invalid',
        '__Host-cc-session=' + 'é'.repeat(64),
      ])
        assert.equal(
          (await request(`${publicOrigin}/api/auth/session`, { ca, cookie }))
            .status,
          401,
        );
      for (const operation of ['postgresql', 'redis', 'kestra', 'artifacts']) {
        const check = await request(
          `${publicOrigin}/api/diagnostics/${operation}`,
          {
            ca,
            cookie: sessionCookie,
            method: 'POST',
            body: {},
            headers: {
              origin: publicOrigin,
              'x-csrf-token': session.csrfToken,
            },
          },
        );
        assert.equal(check.status, 201, check.text);
        assert.equal(JSON.parse(check.text).status, 'passed', check.text);
      }
      assert.equal(
        (await runtime.query('SELECT id FROM cc.artifacts')).rowCount,
        0,
      );
      const runDiagnostic = async (operation) => {
        const response = await request(
          `${publicOrigin}/api/diagnostics/${operation}`,
          {
            ca,
            cookie: sessionCookie,
            method: 'POST',
            body: {},
            headers: {
              origin: publicOrigin,
              'x-csrf-token': session.csrfToken,
            },
          },
        );
        assert.equal(response.status, 201, response.text);
        const result = JSON.parse(response.text);
        assert.equal(
          result.correlationId,
          response.headers['x-correlation-id'],
        );
        return result;
      };
      await migrator.query(
        "ALTER TABLE cc.security_events ADD CONSTRAINT reject_synthetic_transaction CHECK(detail <> 'transaction-fixture')",
      );
      let failedTransaction;
      try {
        failedTransaction = await runDiagnostic('postgresql');
        assert.equal(failedTransaction.status, 'failed');
        assert.equal(
          failedTransaction.message,
          'The check failed. Inspect the service configuration and retry.',
        );
        assert.equal(
          (
            await migrator.query(
              "SELECT id FROM cc.security_events WHERE detail='transaction-fixture'",
            )
          ).rowCount,
          0,
        );
        assert.equal(
          (
            await migrator.query(
              "SELECT id FROM cc.security_events WHERE event='diagnostic-failed' AND correlation_id=$1",
              [failedTransaction.correlationId],
            )
          ).rowCount,
          1,
        );
      } finally {
        await migrator.query(
          'ALTER TABLE cc.security_events DROP CONSTRAINT reject_synthetic_transaction',
        );
      }
      assert.equal((await runDiagnostic('postgresql')).status, 'passed');

      configureRedisAccess(
        'resetkeys',
        '~cc:auth:*',
        '~cc:diagnostics:reservation',
        '~cc:diagnostics:health',
      );
      try {
        const failedRedis = await runDiagnostic('redis');
        assert.equal(failedRedis.status, 'failed');
        assert.equal(
          failedRedis.message,
          'The check failed. Inspect the service configuration and retry.',
        );
        assert.equal(
          (
            await request(`${publicOrigin}/api/auth/session`, {
              ca,
              cookie: sessionCookie,
            })
          ).status,
          200,
        );
      } finally {
        configureRedisAccess('resetkeys', ...applicationRedisAcl.split(' '));
      }
      assert.equal((await runDiagnostic('redis')).status, 'passed');
      const executions = await fetch(
        `${kestraFixture.origin}/api/v1/main/executions/search?namespace=campus.application`,
        { headers: { authorization: kestraFixture.authorization } },
      ).then((response) => response.json());
      assert.ok(
        executions.results.some(
          (execution) => execution.state.current === 'SUCCESS',
        ),
      );
      const duplicateFlow = await fetch(
        `${kestraFixture.origin}/api/v1/main/flows`,
        {
          method: 'POST',
          headers: {
            authorization: kestraFixture.authorization,
            'content-type': 'application/x-yaml',
          },
          body: await readFile('deployment/kestra/phase2-connection.yaml'),
        },
      );
      assert.equal(duplicateFlow.status, 422);
      const rotatedDispatch = randomUUID();
      evidenceSecurity.register('worker-dispatch', rotatedDispatch);
      await kestraFixture.rotateWorker(rotatedDispatch);
      const dispatchBody = {
        executionId: 'rotation-check',
        correlationId: randomUUID(),
        marker: 'synthetic',
      };
      for (const authorization of [undefined, `Bearer ${password}`]) {
        assert.equal(
          (
            await fetch(`${kestraFixture.workerOrigin}/dispatch/synthetic`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(authorization ? { authorization } : {}),
              },
              body: JSON.stringify(dispatchBody),
            })
          ).status,
          401,
        );
      }
      for (const body of [
        { ...dispatchBody, command: 'unavailable-operation' },
        { ...dispatchBody, delayMilliseconds: 10001 },
      ]) {
        const rejected = await fetch(
          `${kestraFixture.workerOrigin}/dispatch/synthetic`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${rotatedDispatch}`,
            },
            body: JSON.stringify(body),
          },
        );
        assert.equal(rejected.status, 400);
        assert.ok(!(await rejected.text()).includes(rotatedDispatch));
      }
      assert.equal(
        (
          await request(`${publicOrigin}/api/diagnostics/arbitrary`, {
            ca,
            cookie: sessionCookie,
            method: 'POST',
            body: {},
            headers: {
              origin: publicOrigin,
              'x-csrf-token': session.csrfToken,
            },
          })
        ).status,
        404,
      );
      const failedDispatch = await request(
        `${publicOrigin}/api/diagnostics/kestra`,
        {
          ca,
          cookie: sessionCookie,
          method: 'POST',
          body: {},
          headers: { origin: publicOrigin, 'x-csrf-token': session.csrfToken },
        },
      );
      assert.equal(JSON.parse(failedDispatch.text).status, 'failed');
      await kestraFixture.rotateKestraDispatch(rotatedDispatch);
      const recoveredDispatch = await request(
        `${publicOrigin}/api/diagnostics/kestra`,
        {
          ca,
          cookie: sessionCookie,
          method: 'POST',
          body: {},
          headers: { origin: publicOrigin, 'x-csrf-token': session.csrfToken },
        },
      );
      assert.equal(JSON.parse(recoveredDispatch.text).status, 'passed');

      assert.equal(
        (await request(valid.callback, { ca, cookie: valid.cookie })).headers
          .location,
        '/login?error=sign-in-failed',
      );
      assert.equal(
        (await login({ wrongState: true })).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      invalidNonce = true;
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      invalidNonce = false;
      invalidAudience = true;
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      invalidAudience = false;
      invalidIssuer = true;
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      invalidIssuer = false;
      subject = 'uninvited';
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      subject = 'administrator';
      for (const container of [names[0], names[1]]) {
        console.log(
          'Pause dependency:',
          container === names[0] ? 'PostgreSQL' : 'Redis',
        );
        docker('pause', container);
        try {
          const start = Date.now();
          assert.equal(
            (
              await request(`${publicOrigin}/api/auth/session`, {
                ca,
                cookie: sessionCookie,
              })
            ).status,
            503,
          );
          assert.ok(
            Date.now() - start < 8000,
            'Paused dependencies must fail within the request budget.',
          );
        } finally {
          docker('unpause', container);
          console.log('Resumed dependency.');
        }
        assert.equal(
          (
            await request(`${publicOrigin}/api/auth/session`, {
              ca,
              cookie: sessionCookie,
            })
          ).status,
          200,
        );
      }
      await redis.set('cc:diagnostics:reservation', randomUUID(), { EX: 60 });
      assert.equal(
        (
          await request(`${publicOrigin}/api/diagnostics/postgresql`, {
            ca,
            cookie: sessionCookie,
            method: 'POST',
            body: {},
            headers: {
              origin: publicOrigin,
              'x-csrf-token': session.csrfToken,
            },
          })
        ).status,
        429,
      );
      await redis.del('cc:diagnostics:reservation');
      const preferences = { theme: 'dark', navigationCollapsed: true };
      for (const headers of [
        {},
        { origin: publicOrigin },
        { origin: 'https://wrong.example', 'x-csrf-token': session.csrfToken },
        { origin: 'null', 'x-csrf-token': session.csrfToken },
        { origin: publicOrigin, 'x-csrf-token': '0'.repeat(64) },
        {
          origin: publicOrigin,
          'x-csrf-token': session.csrfToken,
          'content-type': 'text/plain',
        },
      ]) {
        const denied = await request(`${publicOrigin}/api/auth/preferences`, {
          ca,
          cookie: sessionCookie,
          method: 'POST',
          body: preferences,
          headers,
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers['cache-control'], 'no-store');
        assert.equal(denied.headers['access-control-allow-origin'], undefined);
        assert.equal(JSON.parse(denied.text).code, 'forbidden');
        assert.ok(!denied.text.includes(session.csrfToken));
        assert.ok(!denied.text.includes(password));
      }
      const headers = {
        origin: publicOrigin,
        'x-csrf-token': session.csrfToken,
      };
      for (const body of [
        { ...preferences, theme: 'invalid' },
        { ...preferences, permissions: ['diagnostics:run'] },
      ]) {
        const invalid = await request(`${publicOrigin}/api/auth/preferences`, {
          ca,
          cookie: sessionCookie,
          method: 'POST',
          body,
          headers,
        });
        assert.equal(invalid.status, 400);
        assert.equal(JSON.parse(invalid.text).code, 'invalid-request');
        assert.equal(invalid.headers['cache-control'], 'no-store');
      }
      assert.deepEqual(
        (
          await migrator.query(
            'SELECT preferences FROM cc.application_principals WHERE id=$1',
            [principalId],
          )
        ).rows[0].preferences,
        session.identity.preferences,
      );
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/preferences`, {
            ca,
            cookie: sessionCookie,
            method: 'POST',
            body: preferences,
            headers,
          })
        ).status,
        201,
      );
      assert.deepEqual(
        JSON.parse(
          (
            await request(`${publicOrigin}/api/auth/session`, {
              ca,
              cookie: sessionCookie,
            })
          ).text,
        ).identity.preferences,
        preferences,
      );
      oidcPassword = randomUUID();
      assert.equal(
        (await login()).finish.headers.location,
        '/login?error=sign-in-failed',
      );
      await secret('oidc-secret', oidcPassword);
      await stopApiProcess(api, 'the API process');
      api = await startApi();
      assert.equal((await login()).finish.headers.location, '/');
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: sessionCookie,
          })
        ).status,
        200,
      );
      await callOperator({ action: 'revoke', principalId, expectedVersion: 1 });
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: sessionCookie,
          })
        ).status,
        401,
      );
      await assert.rejects(
        changeApplicationAccess(
          migrator,
          {
            action: 'replace',
            principalId,
            expectedVersion: 1,
            issuer,
            subject: 'administrator',
            displayName: 'Synthetic administrator',
          },
          issuer,
        ),
        /version changed/,
      );
      for (const replacement of [
        { issuer: 'https://untrusted.example.invalid', subject: 'replacement' },
        { issuer, subject: '' },
      ]) {
        await assert.rejects(
          callOperator({
            action: 'replace',
            principalId,
            expectedVersion: 2,
            ...replacement,
            displayName: 'Invalid replacement',
          }),
        );
        const unchanged = (
          await callOperator({ action: 'inspect' })
        ).principals.find((principal) => principal.id === principalId);
        assert.equal(unchanged.permission_version, 2);
        assert.equal(unchanged.enabled, false);
        assert.equal(unchanged.issuer, issuer);
        assert.equal(unchanged.subject, 'administrator');
      }
      const recoveredIdentity = await callOperator({
        action: 'replace',
        principalId,
        expectedVersion: 2,
        issuer,
        subject: 'administrator',
        displayName: 'Synthetic administrator',
      });
      assert.equal(recoveredIdentity.principalId, principalId);
      const second = await login();
      const secondCookie = second.finish.headers['set-cookie']
        .find((entry) => entry.startsWith('__Host-cc-session='))
        .split(';')[0];
      const secondSession = JSON.parse(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: secondCookie,
          })
        ).text,
      );
      let replicaPort = await freePort();
      let replicaOrigin = `https://127.0.0.1:${replicaPort}`;
      let replica = await startApi(replicaPort, (port) => {
        replicaPort = port;
        replicaOrigin = `https://127.0.0.1:${replicaPort}`;
      });
      assert.equal(
        (
          await request(`${replicaOrigin}/api/auth/session`, {
            ca,
            cookie: secondCookie,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request(`${replicaOrigin}/api/auth/logout`, {
            ca,
            cookie: secondCookie,
            method: 'POST',
            body: {},
            headers: {
              origin: publicOrigin,
              'x-csrf-token': secondSession.csrfToken,
            },
          })
        ).status,
        201,
      );
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: secondCookie,
          })
        ).status,
        401,
      );
      for (const expiry of ['absolute', 'idle']) {
        const grant = await login();
        const cookie = grant.finish.headers['set-cookie']
          .find((entry) => entry.startsWith('__Host-cc-session='))
          .split(';')[0];
        const key = `cc:auth:session:${createHash('sha256').update(cookie.split('=')[1]).digest('hex')}`;
        if (expiry === 'absolute') {
          const value = JSON.parse(await redis.get(key));
          value.expiresAt = Date.now() - 1000;
          await redis.set(key, JSON.stringify(value), { EX: 60 });
        } else {
          await redis.expire(key, 1);
          await delay(1100);
        }
        assert.equal(
          (await request(`${publicOrigin}/api/auth/session`, { ca, cookie }))
            .status,
          401,
          expiry,
        );
        assert.equal(await redis.get(key), null);
      }
      const events = await migrator.query(
        'SELECT event,correlation_id,detail FROM cc.security_events',
      );
      for (const event of [
        'access-granted',
        'access-revoked',
        'identity-replaced',
        'login-started',
        'login-succeeded',
        'login-denied',
        'logout',
        'preferences-changed',
        'diagnostic-passed',
      ])
        assert.ok(
          events.rows.some((row) => row.event === event),
          event,
        );
      assert.ok(!output.includes(password));
      assert.ok(!output.includes(session.csrfToken));
      assert.ok(!output.includes('synthetic-access-token'));
      assert.ok(events.rows.some((row) => row.event === 'access-denied'));
      const supportDirectory = join(directory, 'support');
      const { createSupportBundle } = await import(
        '../deployment/installer/support.mjs'
      );
      await createSupportBundle({ directory: supportDirectory, config });
      evidenceSecurity.register(
        'service-authorization',
        kestraFixture.authorization,
      );
      const retainedEvidence = {
        events: JSON.stringify(events.rows),
        api: output,
        worker: captureEvidenceOutput('docker', [
          'logs',
          kestraFixture.workerName,
        ]),
        kestra: captureEvidenceOutput('docker', [
          'logs',
          kestraFixture.kestraName,
        ]),
        executions: JSON.stringify(executions),
        flow: await fetch(
          `${kestraFixture.origin}/api/v1/main/flows/campus.application/phase2_connection`,
          {
            headers: { authorization: kestraFixture.authorization },
          },
        ).then((response) => {
          assert.equal(response.status, 200);
          return response.text();
        }),
        support: await readFile(join(supportDirectory, 'support.json'), 'utf8'),
      };
      for (const [label, bytes] of Object.entries(retainedEvidence)) {
        for (const marker of [
          password,
          oidcPassword,
          rotatedDispatch,
          session.csrfToken,
          'synthetic-access-token',
          kestraFixture.authorization,
        ]) {
          assert.ok(
            !bytes.includes(marker),
            `${label} retains a credential marker.`,
          );
        }
      }
      lifecycle.enter('open the browser');
      browser = await chromium.launch({
        args: ['--host-resolver-rules=MAP host.docker.internal 127.0.0.1'],
      });
      const context = await evidenceSecurity.newContext(browser, {
        ignoreHTTPSErrors: true,
        reducedMotion: 'reduce',
        viewport: { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      const browserErrors = [];
      page.on('pageerror', (error) => browserErrors.push(error.message));
      const policyErrors = [];
      page.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text()))
          policyErrors.push(message.text());
      });
      await openSignInPage(page, {
        publicOrigin,
        evidenceDirectory,
        label: 'sign-in-page',
      });
      await auditAccessibility(page, 'login');
      // Capture the status before navigation replaces the document. The
      // observer starts on every attempt, because a retry loads the origin
      // document.
      let signInProgressObserved = false;
      const recordSignInProgress = (message) => {
        if (message.text() === 'cc-qualification:sign-in-progress')
          signInProgressObserved = true;
      };
      page.on('console', recordSignInProgress);
      try {
        await qualificationHeldSignIn(
          page,
          publicOrigin,
          evidenceDirectory,
          'held-response',
          {
            prepare: async () => {
              signInProgressObserved = false;
              await page.evaluate(() => {
                const observer = new MutationObserver(() => {
                  if (
                    document
                      .querySelector('[role="status"]')
                      ?.textContent?.trim() === 'Connecting to sign-in.'
                  ) {
                    console.debug('cc-qualification:sign-in-progress');
                    observer.disconnect();
                  }
                });
                observer.observe(document.body, {
                  childList: true,
                  subtree: true,
                });
              });
            },
            observe: async () => {
              // The login response stays held until this check passes.
              await expect.poll(() => signInProgressObserved).toBe(true);
            },
          },
        );
      } catch (error) {
        await evidenceSecurity.screenshot(page, {
          path: `${evidenceDirectory}/sign-in-startup-failure.png`,
          fullPage: true,
        });
        await writeFile(
          `${evidenceDirectory}/sign-in-startup-failure.json`,
          JSON.stringify(
            {
              pathname: new URL(page.url()).pathname,
              browserErrorCodes: browserErrors.map(
                (message) =>
                  message.match(/NG[0-9]+|[A-Za-z]+Error/g) ?? ['unclassified'],
              ),
              policyErrorCount: policyErrors.length,
            },
            null,
            2,
          ),
        );
        throw error;
      } finally {
        page.off('console', recordSignInProgress);
      }
      await expect(page.locator('html')).toHaveAttribute(
        'data-theme',
        preferences.theme,
      );
      await expect(page.locator('#identity-title')).toHaveCSS(
        'color',
        'rgb(232, 234, 237)',
      );
      await auditAccessibility(page, 'account');
      if (packaged) {
        const metadata = JSON.parse(
          (await request(`${publicOrigin}/api/application`, { ca })).text,
        );
        const built = JSON.parse(
          docker('image', 'inspect', applicationImages.api),
        )[0];
        assert.equal(
          metadata.build,
          built.Config.Labels['org.opencontainers.image.revision'],
        );
        assert.equal(
          metadata.version,
          built.Config.Labels['org.opencontainers.image.version'],
        );
        await expect(page.locator('footer')).toContainText(metadata.build);
      }
      await page.getByRole('button', { name: 'Choose theme' }).click();
      await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark', {
        timeout: 15000,
      });
      await page
        .getByRole('link', { name: 'Diagnostics', exact: true })
        .first()
        .click();
      await expect(
        page.getByRole('heading', { name: 'Diagnostics', exact: true }),
      ).toBeVisible();
      for (const label of [
        'PostgreSQL',
        'Redis',
        'Kestra',
        'Artifact storage',
      ]) {
        const card = page.getByRole('article').filter({
          has: page.getByRole('heading', { name: label, exact: true }),
        });
        await card
          .getByRole('button', { name: `Check ${label}`, exact: true })
          .click();
        await expect(
          card.getByText(
            'The check passed. The service returned the expected result.',
          ),
        ).toBeVisible();
      }
      const artifactDirectory = evidenceDirectory;
      await mkdir(artifactDirectory, { recursive: true });
      await expect(page.locator('html')).toHaveCSS(
        'background-color',
        'rgb(18, 18, 18)',
      );
      await page.evaluate(() => document.fonts.ready);
      assert.equal(
        await page.evaluate(() =>
          document.fonts.check('24px "Material Symbols Outlined"'),
        ),
        true,
      );
      await evidenceSecurity.screenshot(page, {
        path: `${artifactDirectory}/diagnostics-dark.png`,
        fullPage: true,
      });
      await auditAccessibility(page, 'diagnostics-dark');
      await page.getByRole('button', { name: 'Choose theme' }).click();
      await page.getByRole('menuitem', { name: 'Use light theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(page.locator('html')).toHaveCSS(
        'background-color',
        'rgb(248, 250, 252)',
      );
      await expect(page.getByRole('menu')).toHaveCount(0);
      await evidenceSecurity.screenshot(page, {
        path: `${artifactDirectory}/diagnostics-light.png`,
        fullPage: true,
      });
      await page.keyboard.press('Escape');
      await auditAccessibility(page, 'diagnostics-light');
      await page.getByRole('button', { name: 'Choose theme' }).click();
      await page.getByRole('menuitem', { name: 'Use system theme' }).click();
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await expect(page.locator('html')).toHaveCSS(
        'background-color',
        'rgb(18, 18, 18)',
      );
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveCSS(
        'background-color',
        'rgb(248, 250, 252)',
      );
      await page.evaluate(() => {
        document.body.style.zoom = '2';
      });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await page.getByRole('button', { name: 'Refresh connections' }).focus();
      await expect(
        page.getByRole('button', { name: 'Refresh connections' }),
      ).toBeInViewport();
      await page.evaluate(() => {
        document.body.style.zoom = '';
      });
      const kestraCard = page.getByRole('article').filter({
        has: page.getByRole('heading', { name: 'Kestra', exact: true }),
      });
      docker('pause', kestraFixture.kestraName);
      try {
        await kestraCard
          .getByRole('button', { name: 'Check Kestra', exact: true })
          .click();
        await expect(
          kestraCard.getByText(
            'The service did not respond before the time limit. Check its connection and retry.',
          ),
        ).toBeVisible({ timeout: 12000 });
      } finally {
        docker('unpause', kestraFixture.kestraName);
      }
      await kestraCard
        .getByRole('button', { name: 'Check Kestra', exact: true })
        .click();
      await expect(
        kestraCard.getByText(
          'The check passed. The service returned the expected result.',
        ),
      ).toBeVisible();
      const storageCard = page.getByRole('article').filter({
        has: page.getByRole('heading', {
          name: 'Artifact storage',
          exact: true,
        }),
      });
      await chmod(config.artifacts.location, 0o000);
      try {
        await storageCard
          .getByRole('button', { name: 'Check Artifact storage', exact: true })
          .click();
        await expect(
          storageCard.getByText(
            'The check failed. Inspect the service configuration and retry.',
          ),
        ).toBeVisible();
      } finally {
        await chmod(config.artifacts.location, 0o700);
      }
      await storageCard
        .getByRole('button', { name: 'Check Artifact storage', exact: true })
        .click();
      await expect(
        storageCard.getByText(
          'The check passed. The service returned the expected result.',
        ),
      ).toBeVisible();
      await context.setOffline(true);
      await page.getByRole('button', { name: 'Refresh connections' }).click();
      await expect(page.getByRole('alert')).toContainText(
        'Connection status is unavailable.',
      );
      await expect(
        page.getByText('Out of date', { exact: false }),
      ).toBeVisible();
      assert.equal(
        await page
          .getByText(
            'The check passed. The service returned the expected result.',
          )
          .count(),
        4,
      );
      await context.setOffline(false);
      await page.getByRole('button', { name: 'Refresh connections' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.getByRole('button', { name: 'Choose theme' }).focus();
      await page.keyboard.press('Enter');
      await expect(
        page.getByRole('menuitem', { name: 'Use system theme' }),
      ).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('button', { name: 'Choose theme' }),
      ).toBeFocused();
      await page.setViewportSize({ width: 320, height: 720 });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await page.keyboard.press('Tab');
      assert.ok(
        await page.evaluate(() => document.activeElement !== document.body),
      );
      if (applicationPhase === 3)
        await qualifyInvitationBrowser({
          browser,
          page,
          publicOrigin,
          migrator,
          principalId,
          setSubject: (value) => {
            subject = value;
          },
          auditAccessibility,
          evidenceDirectory,
        });
      if (applicationPhase === 3)
        await qualifyGoogleConnectionApi({
          admin: page.context().request,
          page,
          auditAccessibility,
          publicOrigin,
          migrator,
          evidenceDirectory,
        });
      if (applicationPhase === 3)
        await qualifyGoogleHealth({
          auditAccessibility,
          page,
          publicOrigin,
          migrator,
          directory,
          evidenceDirectory,
        });
      if (applicationPhase === 3) {
        subject = 'administrator';
        lifecycle.enter('customer settings');
        await qualifyCustomerSettings({
          page,
          publicOrigin,
          migrator,
          redis,
          auditAccessibility,
          evidenceDirectory,
          restartApi: async () => {
            for (const [process, label] of [
              [api, 'the API process'],
              [replica, 'the replica process'],
            ])
              await stopApiProcess(process, label);
            api = await startApi();
            replica = await startApi(replicaPort);
          },
        });
      }
      await page
        .getByRole('button', {
          name: /^(Synthetic administrator|Review administrator)$/,
        })
        .click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      await expect(
        page.getByRole('heading', { name: 'Sign in', exact: true }),
      ).toBeVisible();
      assert.deepEqual(browserErrors, []);
      assert.deepEqual(policyErrors, []);
      if (applicationPhase === 3) {
        lifecycle.enter('access revocation');
        await qualifyAccessRevocation({
          login,
          setSubject: (value) => {
            subject = value;
          },
          restartReplica: async () => {
            await stopApiProcess(replica, 'the replica process');
            replica = await startApi(replicaPort);
          },
          restartRedis: async () => {
            redis.destroy();
            docker('stop', names[1]);
            docker('start', names[1]);
            const port = Number(
              docker('port', names[1], '6379/tcp').split(':').at(-1),
            );
            assert.ok(Number.isInteger(port) && port > 0);
            console.log(
              `Redis fixture published port changed after restart: ${port !== redisPort}`,
            );
            redis = createClient({
              url: `redis://127.0.0.1:${port}`,
              password,
            });
            redis.on('error', () => undefined);
            await Promise.race([
              redis.connect(),
              delay(15000).then(() => {
                throw new Error('Redis did not recover after restart');
              }),
            ]);
            assert.equal(await redis.ping(), 'PONG');
            return redis;
          },
          request,
          publicOrigin,
          replicaOrigin,
          ca,
          migrator,
          observer: admin,
          redis,
          evidenceDirectory,
        });
      }
      if (applicationPhase === 3)
        await qualifyAccessRevocationBrowser({
          browser,
          publicOrigin,
          migrator,
          setSubject: (value) => {
            subject = value;
          },
          auditAccessibility,
          evidenceDirectory,
        });
      await evidenceSecurity.close(context);
      if (applicationPhase === 3) {
        lifecycle.enter('google worker');
        await qualifyGoogleWorker({
          fixture: kestraFixture,
          migrator,
          directory,
          evidenceDirectory,
          restartApi: async () => {
            for (const [process, label] of [
              [api, 'the API process'],
              [replica, 'the replica process'],
            ])
              await stopApiProcess(process, label);
            api = await startApi();
            replica = await startApi(replicaPort);
          },
        });
      }
      if (applicationPhase === 3)
        await qualifyGoogleLifecycleApi({
          browser,
          publicOrigin,
          migrator,
          directory,
          evidenceDirectory,
          fixture: kestraFixture,
          setSubject: (value) => {
            subject = value;
          },
        });
      if (applicationPhase === 3)
        await qualifySchoolReferencesApi({
          browser,
          auditAccessibility,
          publicOrigin,
          migrator,
          directory,
          evidenceDirectory,
          setSubject: (value) => {
            subject = value;
          },
        });
      if (applicationPhase === 3)
        await qualifyDevicesApi({
          browser,
          publicOrigin,
          migrator,
          redis,
          directory,
          evidenceDirectory,
          setSubject: (value) => {
            subject = value;
          },
        });
      if (applicationPhase === 3)
        await qualifyDevicesBrowser({
          browser,
          auditAccessibility,
          migrator,
          redis,
          directory,
          publicOrigin,
          evidenceDirectory,
          setSubject: (value) => {
            subject = value;
          },
        });
      docker('stop', names[1]);
      assert.equal(
        (
          await request(`${publicOrigin}/api/auth/session`, {
            ca,
            cookie: sessionCookie,
          })
        ).status,
        503,
      );
      await writeFile(
        `${artifactDirectory}/${packaged ? 'packaged' : 'source'}-integration.json`,
        JSON.stringify(
          {
            status: 'passed',
            phase: applicationPhase,
            sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
              encoding: 'utf8',
            }).trim(),
            recordedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
            environment:
              'one Docker host, synthetic HTTPS OIDC provider, two API replicas, real PostgreSQL, Redis, Kestra, worker, artifact storage, and Chromium',
            browser: browser.version(),
            packagedApplicationImages: packaged,
            images: packaged
              ? Object.fromEntries(
                  Object.entries(applicationImages).map(([service, ref]) => {
                    const inspected = JSON.parse(
                      docker('image', 'inspect', ref),
                    )[0];
                    return [
                      service,
                      {
                        reference: ref,
                        id: inspected.Id,
                        labels: inspected.Config.Labels,
                      },
                    ];
                  }),
                )
              : undefined,
            checks: [
              'paired Google client JSON browser upload and private storage unit coverage',
              'installer-authorized browser enrollment and explicit operator confirmation',
              'enrollment expiry, cancellation, replay, concurrent pairing, and forged callbacks',
              'browser-profile switch rejection, recovery guidance, and enrollment after installer restart',
              'already-enrolled resume and runtime migration privilege denial',
              'setup form accessibility in both themes and keyboard enrollment',
              'OIDC sign-in and forged callback denial',
              'OIDC client credential rotation',
              'worker credential rotation',
              'cross-replica sessions and logout',
              'absolute and idle expiry',
              'revocation and recovery',
              'database and Redis timeout recovery',
              'four live utility operations',
              'execution permission denial for all four utility operations',
              'PostgreSQL transaction rejection, rollback, audit, and retry',
              'Redis diagnostic key denial, preserved session, and retry',
              'origin, CSRF, content-type, and preference-tampering rejection',
              'uncached redacted errors without permissive CORS',
              'browser sign-in and sign-out',
              'persisted preferences',
              'system and explicit themes',
              'offline observation recovery',
              'keyboard focus and menus',
              'CSS zoom 200 percent',
              '320 pixel reflow',
            ],
            limits: [
              'Full deployment profile qualification remains separate.',
              'Human screen-reader walkthrough remains unperformed.',
              'Synthetic provider evidence does not qualify a district identity provider.',
            ],
          },
          null,
          2,
        ),
      );
      if (applicationPhase === 3) {
        const finalSupportDirectory = join(directory, 'phase3-support');
        await createSupportBundle({ directory: finalSupportDirectory, config });
        const redaction = await evidenceSecurity.scan(evidenceDirectory, {
          api: output,
          worker: captureEvidenceOutput('docker', [
            'logs',
            kestraFixture.workerName,
          ]),
          kestra: captureEvidenceOutput('docker', [
            'logs',
            kestraFixture.kestraName,
          ]),
          audit: JSON.stringify(
            (await migrator.query('SELECT * FROM cc.security_events')).rows,
          ),
          support: await readFile(
            join(finalSupportDirectory, 'support.json'),
            'utf8',
          ),
        });
        await writeFile(
          `${evidenceDirectory}/evidence-redaction.json`,
          JSON.stringify(
            {
              ...redaction,
              sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
                encoding: 'utf8',
              }).trim(),
              recordedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        );
      }
    } catch (error) {
      // Print the failing check before the teardown. The test runner prints
      // the error text only when the file's process ends, so a run that a job
      // limit ends would otherwise show no failing check at all. A failed run
      // exits after its teardown, because a bounded step can leave the call
      // that never settled.
      lifecycle.fail();
      lifecycle.report(errorText(error));
      throw error;
    } finally {
      await lifecycle.teardown('finally');
      // A passing run ends on its own. A failed run, or a limit that arrives
      // while this teardown runs, ends the process after the teardown.
      await lifecycle.finish();
    }
  },
);
