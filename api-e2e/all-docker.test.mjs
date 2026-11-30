import { pathToFileURL } from 'node:url';
import { reloadSignInView } from './browser-recovery.mjs';
import { reloadAfterNetworkChange } from './navigation-fixture.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { expect } from '@playwright/test';
import { httpsStartup } from '../deployment/qualification/faults.mjs';
import { startProvider } from './provider-fixture.mjs';
import { applicationBrowser } from './profile-browser.mjs';
import { startRegistry } from './registry-fixture.mjs';
import { qualifyApplicationRestore } from './restore-fixture.mjs';
import {
  qualificationBrowserStep,
  qualificationLinkSignIn,
} from './qualification-sign-in.mjs';
import { loadQualificationBundle } from '../deployment/release/qualification.mjs';
import {
  jobBatchConcurrency,
  kestraWorkerThreads,
} from '../dist/deployment/lib/deployment.js';
import { qualifyInstalledPhase3 } from './phase3-installed-workflows.mjs';
import {
  loadPhase2UpgradeBaseline,
  qualifyPhase2Upgrade,
} from './phase3-upgrade-fixture.mjs';

import { faultAllDocker } from './all-docker-faults-fixture.mjs';
import { qualifyAllDockerCertificates } from './all-docker-certificates-fixture.mjs';
import { qualifyInstalledUpdate } from './phase3-update-fixture.mjs';
import { createInstalledLifecycleProof } from './phase3-lifecycle-fixture.mjs';
import { qualifyInstalledCapacity } from './phase3-capacity-faults.mjs';
import { qualifyInstalledProviderFaults } from './phase3-provider-faults.mjs';

const phase3Update = process.env.CC_AUTH_PHASE3_UPDATE === '1';
const phase3Lifecycle = process.env.CC_AUTH_PHASE3_LIFECYCLE === '1';
const phase3CapacityFaults = process.env.CC_AUTH_PHASE3_CAPACITY_FAULTS === '1';
const phase3CertificateFaults =
  process.env.CC_AUTH_PHASE3_CERTIFICATE_FAULTS === '1';
const phase3ProviderFaults = process.env.CC_AUTH_PHASE3_PROVIDER_FAULTS === '1';
const phase3Faults =
  process.env.CC_AUTH_PHASE3_FAULTS === '1' ||
  phase3ProviderFaults ||
  phase3CertificateFaults ||
  phase3CapacityFaults;
assert.ok(
  [
    process.env.CC_AUTH_PHASE3_FAULTS === '1',
    phase3ProviderFaults,
    phase3CertificateFaults,
    phase3CapacityFaults,
  ].filter(Boolean).length <= 1,
  'Select one Phase 3 fault group.',
);
const faultTarget = phase3CapacityFaults
  ? 'phase3-capacity-fault-integration'
  : phase3CertificateFaults
    ? 'phase3-certificate-fault-integration'
    : phase3ProviderFaults
      ? 'phase3-provider-fault-integration'
      : 'phase3-fault-integration';
const phase3Restore = process.env.CC_AUTH_PHASE3_RESTORE === '1';
const phase3Upgrade = process.env.CC_AUTH_PHASE3_UPGRADE === '1';
const phase3Workflows =
  process.env.CC_AUTH_PHASE3_WORKFLOWS === '1' ||
  phase3Upgrade ||
  phase3Faults ||
  phase3Lifecycle ||
  phase3Update;
assert.ok(
  !(phase3Restore && phase3Workflows) &&
    [phase3Upgrade, phase3Faults, phase3Lifecycle, phase3Update].filter(Boolean)
      .length <= 1,
  'Select one Phase 3 profile qualification mode.',
);
const applicationPhase = phase3Restore || phase3Workflows ? 3 : 2;
assert.ok(
  !(phase3Upgrade || phase3Faults || phase3Lifecycle || phase3Update) ||
    process.env.CC_AUTH_INSTALLER_ROOT,
  'Upgrade, fault, and lifecycle qualification require the verified Phase 3 installer directory.',
);

const execute = promisify(execFile);
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 240000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();

test(
  `the all-Docker installer installs Phase ${applicationPhase} and restores application access through resume and restart`,
  { timeout: applicationPhase === 3 ? 900000 : 360000 },
  async () => {
    const startedAt = Date.now();
    const harnessRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const harnessWorkingTree = execFileSync(
      'git',
      ['status', '--porcelain', '--untracked-files=no'],
      {
        encoding: 'utf8',
      },
    ).trim()
      ? 'uncommitted-candidate'
      : 'clean';
    const evidenceDirectory = phase3Update
      ? 'dist/phase-3-update'
      : phase3Lifecycle
        ? 'dist/phase-3-lifecycle'
        : phase3Faults
          ? phase3CapacityFaults
            ? 'dist/phase-3-capacity-faults'
            : phase3CertificateFaults
              ? 'dist/phase-3-certificate-faults'
              : phase3ProviderFaults
                ? 'dist/phase-3-provider-faults'
                : 'dist/phase-3-faults'
          : phase3Restore
            ? 'dist/phase-3-recovery'
            : phase3Upgrade
              ? 'dist/phase-3-upgrade'
              : phase3Workflows
                ? 'dist/phase-3-installation'
                : 'dist/phase-2-evidence';
    await mkdir(evidenceDirectory, { recursive: true });
    const root = await mkdtemp(
      join(tmpdir(), `cc-phase${applicationPhase}-compose-`),
    );
    const project = `cc-phase${applicationPhase}-${randomUUID().slice(0, 12)}`;
    const composePath = join(root, 'docker-compose.json');
    const bin = join(root, 'qualification-bin');
    const runtimePath = join(root, 'qualification-runtime.json');
    const compose = (...args) =>
      execFileSync(
        join(bin, 'docker'),
        ['compose', '-f', composePath, '-p', project, ...args],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 240000,
          maxBuffer: 8 * 1024 * 1024,
        },
      ).trim();
    const operatorPath = join(root, 'operator.json');
    const installerRoot = resolve(process.env.CC_AUTH_INSTALLER_ROOT ?? '.');
    const baseline = phase3Upgrade
      ? await loadPhase2UpgradeBaseline(
          process.env.CC_AUTH_BASELINE_INSTALLER_ROOT,
        )
      : undefined;
    let activeInstallerRoot = baseline?.root ?? installerRoot;
    const {
      applicationAccess: deliveredApplicationAccess,
      operatorEnrollmentRequest,
    } = await import(
      pathToFileURL(
        join(installerRoot, 'deployment/installer/application-enrollment.mjs'),
      ).href
    );
    const applicationAccess = (operator, input) =>
      deliveredApplicationAccess(
        operator,
        input,
        async (file, args, { input: payload } = {}) => {
          const invocation = execute(file, args, {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            timeout: 300000,
            maxBuffer: 4 * 1024 * 1024,
          });
          invocation.child.stdin.on('error', () => undefined);
          invocation.child.stdin.end(payload);
          try {
            return (await invocation).stdout.trim();
          } catch {
            throw new Error(
              'Installed application enrollment failed through the qualification runtime.',
            );
          }
        },
      );
    const installerInvocations = [];
    const cli = async (command) => {
      const startedAt = Date.now();
      const result = JSON.parse(
        (
          await execute(
            process.execPath,
            [
              join(activeInstallerRoot, 'deployment/installer/cli.mjs'),
              command,
              operatorPath,
              '--qualification',
            ],
            {
              env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
              timeout: 300000,
              maxBuffer: 8 * 1024 * 1024,
            },
          )
        ).stdout,
      );
      installerInvocations.push({
        command,
        status: result.status,
        durationMs: Date.now() - startedAt,
      });
      return result;
    };
    let provider;
    let registry;
    let rendered;
    let failed = false;
    try {
      const portServer = createServer().listen(0, '127.0.0.1');
      await once(portServer, 'listening');
      const port = portServer.address().port;
      await new Promise((done) => portServer.close(done));
      const publicOrigin = `https://campus.example.org:${port}`;
      const privateRoot = join(root, 'private');
      await mkdir(privateRoot, { mode: 0o700 });
      const certPath = join(privateRoot, 'edge-certificate');
      const keyPath = join(privateRoot, 'edge-private-key');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:campus.example.org,DNS:localhost,DNS:host.docker.internal,IP:127.0.0.1',
        ],
        { stdio: 'ignore' },
      );
      const password = randomUUID();
      await writeFile(join(privateRoot, 'oidc-client'), password, {
        mode: 0o600,
      });
      provider = await startProvider({
        certificate: await readFile(certPath),
        privateKey: await readFile(keyPath),
        publicOrigin,
        password,
      });
      const config = JSON.parse(
        await readFile('deployment/examples/all-docker.json', 'utf8'),
      );
      config.phase = applicationPhase;
      if (applicationPhase === 3) {
        config.googleConnection = {
          keyId: 'isolated-google-recovery-key',
          encryptionKeySecretRef: {
            provider: 'file',
            path: '/run/secrets/google-recovery-key',
          },
        };
        await writeFile(
          join(privateRoot, 'google-recovery-key'),
          randomBytes(32),
          {
            mode: 0o600,
          },
        );
        await writeFile(
          join(root, 'google-connection-preload.cjs'),
          await readFile('api-e2e/google-connection-preload.cjs'),
          { mode: 0o644 },
        );
      }
      if (phase3ProviderFaults)
        await writeFile(join(root, 'google-health-fault.json'), '{}', {
          mode: 0o644,
        });
      config.services.api.placement.replicas = 2;
      config.services.edge.access = 'application';
      config.services.edge.endpoint.url = publicOrigin;
      config.applicationAuth = {
        issuer: provider.issuer,
        clientId: 'qualification',
        publicOrigin,
        clientSecretRef: { provider: 'file', path: '/run/secrets/oidc-client' },
      };
      const revisions = new Set();
      const images = Object.fromEntries(
        ['frontend', 'api', 'worker'].map((service) => {
          const reference =
            process.env[`CC_AUTH_${service.toUpperCase()}_IMAGE`] ??
            `campus-commander/${service}:cc-6`;
          const image = JSON.parse(docker('image', 'inspect', reference))[0];
          assert.ok(image.RepoDigests.length >= 1);
          revisions.add(
            image.Config.Labels['org.opencontainers.image.revision'],
          );
          return [
            service === 'worker' ? 'workers' : service,
            reference.includes('@sha256:') ? reference : image.RepoDigests[0],
          ];
        }),
      );
      assert.equal(
        revisions.size,
        1,
        'All application images must identify the same source revision.',
      );
      const [imageBuildId] = revisions;
      assert.match(imageBuildId, /^[a-f0-9]{40}(?:-dirty)?$/);
      const sourceRevision = imageBuildId.slice(0, 40);
      const workingTree = imageBuildId.endsWith('-dirty')
        ? 'uncommitted-candidate'
        : 'clean';
      const published = Object.values(images).every((image) =>
        image.startsWith('ghcr.io/campuscommander/'),
      );
      if (published) assert.equal(workingTree, 'clean');
      config.images = images;
      const release = {
        schemaVersion: 1,
        sourceRevision,
        phase: applicationPhase,
        qualification: 'candidate-only',
        workingTree,
        sourceRevisionMeaning:
          workingTree === 'clean'
            ? 'image source revision'
            : 'base revision before local image changes',
        images,
        architectures: ['linux/amd64'],
      };
      if (!published)
        registry = await startRegistry({ relayImage: images.api });
      let installationRelease = registry
        ? await registry.mirror(release, `phase${applicationPhase}`)
        : release;
      let bundleManifestSha256;
      if (process.env.CC_AUTH_INSTALLER_ROOT) {
        assert.equal(
          registry,
          undefined,
          'A published installer bundle requires published image references.',
        );
        const bundle = await loadQualificationBundle(installerRoot, {
          phase: applicationPhase,
          sourceRevision,
          images,
        });
        installationRelease = bundle.manifest;
        bundleManifestSha256 = bundle.manifestSha256;
      }
      config.images = installationRelease.images;
      const configPath = join(root, 'deployment.json');
      const initialConfig = baseline
        ? { ...config, phase: 2, images: baseline.manifest.images }
        : config;
      if (baseline) delete initialConfig.googleConnection;
      await writeFile(configPath, JSON.stringify(initialConfig), {
        mode: 0o600,
      });
      const releasePath = join(root, 'release.json');
      await writeFile(
        releasePath,
        JSON.stringify(baseline?.manifest ?? installationRelease),
        {
          mode: 0o600,
        },
      );
      await writeFile(
        operatorPath,
        JSON.stringify({
          installationRoot: root,
          configurationPath: configPath,
          releasePath,
          releaseRoot: baseline
            ? baseline.root
            : process.env.CC_AUTH_INSTALLER_ROOT
              ? installerRoot
              : root,
          project,
          connectAddress: '127.0.0.1',
          bindAddress: '127.0.0.1',
          localRegistryHttp: Boolean(registry),
          preflightExceptions: [
            {
              name: 'district-dns',
              reason:
                'The synthetic provider and edge use isolated loopback routing.',
            },
            {
              name: 'time-synchronization',
              reason:
                'The disposable fixture does not establish district time-service evidence.',
            },
            {
              name: 'storage-capacity',
              reason:
                'The synthetic fixture does not reserve district storage capacity.',
            },
          ],
        }),
        { mode: 0o600 },
      );
      await mkdir(bin, { mode: 0o700 });
      const realDocker = execFileSync('which', ['docker'], {
        encoding: 'utf8',
      }).trim();
      // Preserve installer output. Only the fixture runtime trusts the synthetic provider.
      await writeFile(
        join(bin, 'docker'),
        `#!${process.execPath}
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const args=process.argv.slice(2), index=args.indexOf('-f')+1;
if(args[0]==='compose' && args[index]===${JSON.stringify(composePath)} && fs.existsSync(args[index])) {
  const doc=JSON.parse(fs.readFileSync(args[index]));
  doc.services.api.environment.NODE_EXTRA_CA_CERTS='/run/qualification/ca.pem';
  doc.services.api.extra_hosts=['host.docker.internal:host-gateway'];
  doc.services.api.volumes.push({type:'bind',source:${JSON.stringify(certPath)},target:'/run/qualification/ca.pem',read_only:true});
  if(JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'runtime/profile.json'))})).phase===3)for(const service of ['api','workers']){
    doc.services[service].environment.NODE_OPTIONS='--require=/run/qualification/google-connection-preload.cjs';
    doc.services[service].volumes.push({type:'bind',source:${JSON.stringify(join(root, 'google-connection-preload.cjs'))},target:'/run/qualification/google-connection-preload.cjs',read_only:true});
  }
  if(${phase3ProviderFaults})for(const service of ['api','workers']) doc.services[service].volumes.push({type:'bind',source:${JSON.stringify(join(root, 'google-health-fault.json'))},target:'/run/qualification/google-health-fault.json',read_only:true});
  if(${phase3CapacityFaults}) {
    const volume=doc.volumes?.artifacts;
    if(!volume || volume.external || volume.name)throw Error('Capacity qualification requires its rendered artifact volume.');
    doc.volumes.artifacts={...volume,driver:'local',driver_opts:{type:'tmpfs',device:'tmpfs',o:'size=16m,uid=1000,gid=1000,mode=0700'}};
  }
  fs.writeFileSync(${JSON.stringify(runtimePath)},JSON.stringify(doc),{mode:0o600});
  args[index]=${JSON.stringify(runtimePath)};
}
const result=spawnSync(${JSON.stringify(realDocker)},args,{stdio:'inherit'});
process.exit(result.status??1);
`,
        { mode: 0o700 },
      );
      process.stdout.write(
        'Installing the all-Docker application through the CLI.\n',
      );
      assert.equal((await cli('prepare')).status, 'prepared');
      rendered = JSON.parse(await readFile(composePath, 'utf8'));
      const batchConcurrency = jobBatchConcurrency(
        config.services.workers.placement.resources,
      );
      assert.equal(
        rendered.services.api.environment.CC_JOB_BATCH_CONCURRENCY,
        String(batchConcurrency),
      );
      for (const [name, service] of Object.entries(rendered.services))
        if (name !== 'api')
          assert.equal(
            service.environment?.CC_JOB_BATCH_CONCURRENCY,
            undefined,
            `${name} must not hold the installer batch value`,
          );
      assert.ok(
        rendered.services.kestra.command[0].endsWith(
          `--worker-thread ${kestraWorkerThreads(batchConcurrency)}`,
        ),
      );
      assert.equal((await cli('resume')).status, 'ready');
      assert.equal((await cli('resume')).status, 'ready');
      let originalRender = await readFile(composePath, 'utf8');
      const bootstrapFile = join(privateRoot, 'bootstrap');
      const readiness = await httpsStartup({
        url: publicOrigin,
        connectAddress: '127.0.0.1',
        caFile: certPath,
        bootstrapFile,
      });
      assert.equal(readiness.status, 'ready');
      assert.equal(readiness.checks.length, 8);
      const setupOperator = JSON.parse(await readFile(operatorPath, 'utf8'));
      await writeFile(
        join(root, 'setup-record.json'),
        JSON.stringify({
          ...(phase3Update
            ? {
                schemaVersion: 1,
                qualification: true,
                candidateAcknowledgement: 'candidate-lab',
              }
            : {}),
          selfSignedCertificate: true,
        }),
        { mode: 0o600 },
      );
      const attempt = await operatorEnrollmentRequest(config, setupOperator, {
        action: 'start',
      });
      assert.match(attempt.code, /^[a-f0-9]{64}$/);
      await operatorEnrollmentRequest(config, setupOperator, {
        action: 'cancel',
        id: attempt.id,
      });
      const enrolled = await applicationAccess(
        JSON.parse(await readFile(operatorPath, 'utf8')),
        {
          action: 'initialize',
          issuer: provider.issuer,
          subject: 'administrator',
          displayName: 'Synthetic administrator',
        },
      );
      assert.ok(enrolled.principalId);
      const upgrade = baseline
        ? await qualifyPhase2Upgrade({
            root,
            config,
            release: installationRelease,
            baseline,
            compose,
            cli,
            activateTarget: () => {
              activeInstallerRoot = installerRoot;
            },
            operatorPath,
            configPath,
            releasePath,
            installerRoot,
            publicOrigin,
          })
        : undefined;
      if (upgrade) originalRender = await readFile(composePath, 'utf8');
      if (applicationPhase === 3)
        await applicationAccess(
          JSON.parse(await readFile(operatorPath, 'utf8')),
          {
            action: 'confirm-platform-administrator',
            principalId: enrolled.principalId,
            expectedVersion: 1,
            confirmation: 'grant-platform-administrator',
          },
        );
      const replicaObservations = [];
      const navigationRecovery = [];
      let sessionCookie;
      const verifyReplicas = async (context, phase, expectedStatus = 200) => {
        if (context) {
          sessionCookie = (await context.cookies())
            .filter((cookie) => cookie.name.startsWith('__Host-'))
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join('; ');
        }
        assert.ok(sessionCookie);
        const replicas = compose('ps', '--quiet', 'api')
          .split('\n')
          .filter(Boolean);
        assert.equal(replicas.length, 2);
        for (const replica of replicas) {
          const inspected = JSON.parse(docker('inspect', replica))[0];
          const endpoint = new URL(config.services.api.endpoint.url);
          endpoint.hostname =
            inspected.NetworkSettings.Networks[`${project}_internal`].IPAddress;
          endpoint.pathname = '/api/auth/session';
          let observation;
          await expect
            .poll(
              () => {
                observation = JSON.parse(
                  execFileSync(
                    'docker',
                    [
                      'exec',
                      '-i',
                      replicas[0],
                      'node',
                      '--input-type=module',
                      '-e',
                      `import fs from 'node:fs';const input=JSON.parse(fs.readFileSync(0,'utf8'));
const response=await fetch(input.url,{headers:{cookie:input.cookie,host:input.host,'x-forwarded-proto':'https'},signal:AbortSignal.timeout(10000)});
let body;try{body=await response.json()}catch{}
console.log(JSON.stringify({status:response.status,principalId:body?.identity?.id}));`,
                    ],
                    {
                      input: JSON.stringify({
                        url: endpoint.href,
                        cookie: sessionCookie,
                        host: new URL(publicOrigin).host,
                      }),
                      encoding: 'utf8',
                      stdio: ['pipe', 'pipe', 'pipe'],
                      timeout: 15000,
                    },
                  ),
                );
                return observation.status;
              },
              { timeout: 30000 },
            )
            .toBe(expectedStatus);
          if (expectedStatus === 200)
            assert.equal(observation.principalId, enrolled.principalId);
          replicaObservations.push({
            phase,
            container: replica,
            ...observation,
          });
        }
      };
      const addresses = () =>
        Object.fromEntries(
          ['api', 'frontend', 'workers'].map((service) => [
            service,
            JSON.parse(docker('inspect', `${project}-${service}-1`))[0]
              .NetworkSettings.Networks[`${project}_internal`].IPAddress,
          ]),
        );
      const initialAddresses = addresses();
      let installedWorkflows;
      let lifecycleProof;
      let guidedUpdate;
      const browser = await applicationBrowser(
        publicOrigin,
        async ({ page, context, checks }) => {
          await verifyReplicas(context, 'initial-session');
          if (phase3Workflows) {
            installedWorkflows = await qualifyInstalledPhase3({
              page,
              publicOrigin,
              provider,
              evidenceDirectory,
            });
            await checks();
          }
          await page.getByRole('button', { name: 'Choose theme' }).click();
          await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
          await expect(page.locator('html')).toHaveAttribute(
            'data-theme',
            'dark',
          );
          if (phase3Lifecycle)
            lifecycleProof = await createInstalledLifecycleProof({
              root,
              project,
              config,
              release: installationRelease,
              compose,
              id: (service) => compose('ps', '--quiet', service).split('\n')[0],
              cli,
              operatorPath,
              evidenceDirectory,
              installerInvocations,
              evidenceIdentity: {
                harnessRevision,
                harnessWorkingTree,
                bundleManifestSha256,
                command:
                  'npm exec -- nx run api-e2e:phase3-lifecycle-integration',
                environment: {
                  nodeVersion: process.version,
                  platform: process.platform,
                  architecture: process.arch,
                  browser: page.context().browser().version(),
                },
              },
            });
          if (phase3Faults) {
            const qualifyFaults = phase3CapacityFaults
              ? qualifyInstalledCapacity
              : phase3CertificateFaults
                ? qualifyAllDockerCertificates
                : phase3ProviderFaults
                  ? qualifyInstalledProviderFaults
                  : faultAllDocker;
            await qualifyFaults({
              root,
              project,
              config,
              release: installationRelease,
              compose,
              id: (service) => compose('ps', '--quiet', service).split('\n')[0],
              page,
              checks,
              evidencePath: `${evidenceDirectory}/all-docker-faults.json`,
              evidenceIdentity: {
                harnessRevision,
                harnessWorkingTree,
                bundleManifestSha256,
                command: `npm exec -- nx run api-e2e:${faultTarget}`,
              },
            });
            await installedWorkflows.verifyAfterRestart();
            await verifyReplicas(context, 'fault-recovery-session');
          }
          compose('restart', 'api', 'frontend', 'workers');
          compose('up', '-d', '--wait', '--wait-timeout', '120');
          const restartedAddresses = addresses();
          await verifyReplicas(context, 'restart-session');
          await installedWorkflows?.verifyAfterRestart();
          await lifecycleProof?.verify('restart');
          navigationRecovery.push({
            phase: 'restart',
            ...(await reloadAfterNetworkChange(page, {
              ready: () =>
                expect(
                  page.getByRole('heading', {
                    name: 'Diagnostics',
                    exact: true,
                  }),
                ).toBeVisible({ timeout: 15000 }),
            })),
          });
          await expect(page.locator('html')).toHaveAttribute(
            'data-theme',
            'dark',
          );
          await checks({ recoverySeconds: 60 });
          for (const command of ['stop', 'uninstall']) {
            assert.equal((await cli(command)).dataPreserved, true);
            assert.equal((await cli('resume')).status, 'ready');
            await qualificationBrowserStep(
              page,
              publicOrigin,
              evidenceDirectory,
              `all-docker-phase-${applicationPhase}-${command}-resume`,
              async () => {
                navigationRecovery.push({
                  phase: `${command}-resume`,
                  // The resume aborts a page load. The reload keeps the
                  // Playwright budget and starts again after a network change,
                  // and it accepts the expected 401 of the session read.
                  ...(await reloadSignInView(page)),
                });
              },
              // The action recovers through reloadSignInView and
              // appends its recovery record. A step retry would multiply both.
              { retryOnNetworkChange: false },
            );
            // The sign-in link flow runs inside the step, so the step
            // recovers a navigation that the resume leaves pending.
            await qualificationLinkSignIn(
              page,
              publicOrigin,
              evidenceDirectory,
              `all-docker-phase-${applicationPhase}-${command}-resume`,
            );
            await expect(page.locator('html')).toHaveAttribute(
              'data-theme',
              'dark',
            );
            await checks({ recoverySeconds: 60 });
            await verifyReplicas(context, `${command}-resume-session`);
            await lifecycleProof?.verify(`${command}-resume`);
          }
          if (phase3Update)
            guidedUpdate = await qualifyInstalledUpdate({
              root,
              project,
              config,
              release: installationRelease,
              compose,
              id: (service) => compose('ps', '-q', service).split('\n')[0],
              bin,
              cli,
              activateTarget: (targetRoot) => {
                activeInstallerRoot = targetRoot;
              },
              evidencePath: `${evidenceDirectory}/all-docker-update.json`,
              evidenceIdentity: {
                harnessRevision,
                harnessWorkingTree,
                bundleManifestSha256,
                command: 'npm exec -- nx run api-e2e:phase3-update-integration',
                environment: {
                  nodeVersion: process.version,
                  platform: process.platform,
                  architecture: process.arch,
                  browser: page.context().browser().version(),
                },
              },
              verifyAfterUpdate: async () => {
                await reloadAfterNetworkChange(page);
                if (
                  await page
                    .getByRole('link', { name: 'Sign in to Campus Commander' })
                    .isVisible()
                ) {
                  await qualificationLinkSignIn(
                    page,
                    publicOrigin,
                    evidenceDirectory,
                    'all-docker-guided-update',
                  );
                }
                await expect(page.locator('html')).toHaveAttribute(
                  'data-theme',
                  'dark',
                );
                await installedWorkflows.verifyAfterRestart();
                await checks({ recoverySeconds: 60 });
                await verifyReplicas(context, 'guided-update-session');
              },
            });
          let restoration;
          if (phase3Restore) {
            await writeFile(join(privateRoot, 'backup-key'), randomBytes(32), {
              mode: 0o600,
            });
            restoration = await qualifyApplicationRestore({
              root,
              config,
              release: installationRelease,
              compose,
              resolveSecret: (ref) =>
                readFile(join(privateRoot, basename(ref.path))),
              keyRecovery: {
                id: 'isolated-phase3-backup',
                version: 1,
                reference: {
                  provider: 'file',
                  path: '/run/secrets/backup-key',
                },
              },
              caFile: certPath,
              page,
              context,
              provider,
            });
            await mkdir('dist/phase-3-recovery', { recursive: true });
            await writeFile(
              'dist/phase-3-recovery/all-docker-restore.json',
              JSON.stringify(restoration, null, 2),
            );
          }
          return {
            ...(restoration ? { restoration } : {}),
            restartRecoveryBoundSeconds: 60,
            networkAddresses: {
              before: initialAddresses,
              after: restartedAddresses,
            },
          };
        },
      );
      await verifyReplicas(undefined, 'signed-out-session', 401);
      await lifecycleProof?.erase();
      if (!phase3Update)
        assert.equal(await readFile(composePath, 'utf8'), originalRender);
      assert.deepEqual(
        JSON.parse(await readFile(releasePath, 'utf8')),
        installationRelease,
      );
      if (installedWorkflows) {
        assert.ok(
          Object.values(installedWorkflows.report.checks).every(
            (value) => value === true,
          ),
        );
        await writeFile(
          `${evidenceDirectory}/phase3-workflows.json`,
          JSON.stringify(
            {
              schemaVersion: 1,
              recordedAt: new Date().toISOString(),
              phase: 3,
              profile: 'all-docker',
              sourceRevision,
              harnessRevision,
              harnessWorkingTree,
              images,
              installer: {
                source: process.env.CC_AUTH_INSTALLER_ROOT
                  ? 'extracted-published-bundle'
                  : 'workspace',
                bundleManifestSha256,
              },
              command: phase3Update
                ? 'npm exec -- nx run api-e2e:phase3-update-integration'
                : phase3Lifecycle
                  ? 'npm exec -- nx run api-e2e:phase3-lifecycle-integration'
                  : phase3Faults
                    ? `npm exec -- nx run api-e2e:${faultTarget}`
                    : phase3Upgrade
                      ? 'npm exec -- nx run api-e2e:phase3-upgrade-integration'
                      : 'npm exec -- nx run api-e2e:phase3-install-integration',
              environment: {
                nodeVersion: process.version,
                platform: process.platform,
                architecture: process.arch,
                browser: browser.browser,
              },
              ...installedWorkflows.report,
            },
            null,
            2,
          ) + '\n',
        );
      }
      if (upgrade) {
        assert.ok(
          Object.values(installedWorkflows.report.checks).every(
            (value) => value === true,
          ),
        );
        await writeFile(
          `${evidenceDirectory}/all-docker-upgrade.json`,
          JSON.stringify(
            {
              schemaVersion: 1,
              phase: 3,
              profile: 'all-docker',
              sourceRevision,
              harnessRevision,
              harnessWorkingTree,
              images,
              bundleManifestSha256,
              command: 'npm exec -- nx run api-e2e:phase3-upgrade-integration',
              environment: {
                nodeVersion: process.version,
                platform: process.platform,
                architecture: process.arch,
                browser: browser.browser,
              },
              recordedAt: new Date().toISOString(),
              ...upgrade,
              postUpgradeWorkflows: installedWorkflows.report,
            },
            null,
            2,
          ) + '\n',
        );
      }
      if (browser.screenReader) {
        await writeFile(
          'dist/phase-2-evidence/screen-reader.json',
          JSON.stringify(
            {
              ...browser.screenReader,
              images,
              application: {
                status: browser.status,
                operations: browser.operations,
                observations: browser.observations,
              },
            },
            null,
            2,
          ),
        );
      }
      await writeFile(
        `${evidenceDirectory}/all-docker-profile.json`,
        JSON.stringify(
          {
            status: 'passed',
            profile: 'all-docker',
            phase: applicationPhase,
            command: phase3Update
              ? 'npm exec -- nx run api-e2e:phase3-update-integration'
              : phase3Lifecycle
                ? 'npm exec -- nx run api-e2e:phase3-lifecycle-integration'
                : phase3Faults
                  ? `npm exec -- nx run api-e2e:${faultTarget}`
                  : phase3Restore
                    ? 'npm exec -- nx run api-e2e:phase3-restore-integration'
                    : phase3Upgrade
                      ? 'npm exec -- nx run api-e2e:phase3-upgrade-integration'
                      : phase3Workflows
                        ? 'npm exec -- nx run api-e2e:phase3-install-integration'
                        : 'npm exec -- nx run api-e2e:all-docker-integration',
            environment: {
              nodeVersion: process.version,
              platform: process.platform,
              architecture: process.arch,
              ci: process.env.CI === 'true',
            },
            recordedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
            images,
            sourceRevision,
            harnessRevision,
            harnessWorkingTree,
            imageBuildId,
            workingTree,
            imageMirrors: registry?.copies ?? [],
            installer: {
              status: 'passed',
              commands: [
                'prepare',
                'resume',
                'resume',
                'stop',
                'resume',
                'uninstall',
                'resume',
              ],
              ...(upgrade ? { upgradeCommands: ['upgrade', 'resume'] } : {}),
              repeatedResume: true,
              redisSessionsDiscarded: true,
              freshSignInPreservesPreferences: true,
              originalRenderPreserved: !phase3Update,
              ...(guidedUpdate ? { guidedUpdate } : {}),
              bundleManifestSha256,
              source: process.env.CC_AUTH_INSTALLER_ROOT
                ? 'extracted-published-bundle'
                : 'workspace',
            },
            browser,
            readinessChecks: readiness.checks.map(({ name }) => name),
            sessionSurvivedRestart: true,
            apiReplicaCount: 2,
            replicaObservations,
            navigationRecovery,
            logoutRejectedAcrossReplicas: true,
            limits: [
              'Synthetic provider CA and loopback port replace district ingress.',
              ...(phase3Restore
                ? [
                    'This report covers installation, resume, and restart. The separate restore report covers the isolated target. Upgrade requires separate evidence.',
                  ]
                : upgrade
                  ? [
                      'Isolated restore and complete fault qualification require separate evidence.',
                    ]
                  : [
                      'Upgrade and isolated restore require separate evidence.',
                    ]),
            ],
          },
          null,
          2,
        ),
      );
    } catch (error) {
      failed = true;
      process.stderr.write(`Qualification fixture: ${project} at ${root}\n`);
      if (rendered) {
        try {
          process.stderr.write(compose('ps', '-a'));
        } catch {
          /* Preserve the original failure. */
        }
      }
      throw error;
    } finally {
      if (
        rendered &&
        !(failed && process.env.CC_PHASE2_KEEP_FIXTURE === 'true')
      )
        compose('down', '--volumes', '--remove-orphans');
      await provider?.close();
      await registry?.close();
      if (!(failed && process.env.CC_PHASE2_KEEP_FIXTURE === 'true'))
        await rm(root, { recursive: true, force: true });
    }
  },
);
