import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { checkServerIdentity } from 'node:tls';
import {
  parseDeploymentConfig,
  type DeploymentConfig,
  type SecretReference,
} from 'deployment';
import {
  type CredentialCipher,
  loadCredentialCipher,
  GoogleConnectionProvider,
  GoogleDeviceReader,
  GoogleUserReader,
  personDriveClient,
  type GoogleReadRequest,
} from '@campus/google-connection';
import type { EntitySyncBatchRequest } from '@campus/application-contracts';
import { createJobFileStore } from '@campus/job-files';
import { DeviceSync, type DeviceSyncRequest } from './device-sync';
import { protectSecretValue } from './error-log';
import {
  JobStepFrame,
  type JobStepAnswer,
  type JobStepRequest,
} from './job-steps';
import { JOB_TYPES, defineJobTypes } from './job-types';
import { deviceJobTypes } from './device-job-types';
import { UserSync, type UserSyncRequest } from './user-sync';
import { createEntityReader } from './entity-reader';
import {
  WorkerRedis,
  deferredEntityCache,
  noEntityCache,
  type EntityCache,
} from './entity-cache';
import { EntitySyncBatch, type EntityReader } from './entity-sync';
import {
  DeviceExportJobs,
  type DeviceExportAnswer,
  type DeviceExportRequest,
  type DeviceExportSheetAccess,
  type DeviceExportSheetClient,
} from './device-export';
import {
  JobBatchRunner,
  type JobBatchAnswer,
  type JobBatchRequest,
} from './job-batch-runner';
import {
  JobBatchPoll,
  type JobBatchPollAnswer,
  type JobBatchPollRequest,
} from './job-batch-poll';
import {
  JobBatchReconcile,
  type JobBatchReconcileAnswer,
  type JobBatchReconcileRequest,
} from './job-batch-reconcile';
import {
  createDeviceExportStore,
  type DeviceArtifactStore,
} from './device-export-store';
import {
  DeviceImportJobs,
  type DeviceImportAnswer,
  type DeviceImportDatabase,
  type DeviceImportRequest,
} from './device-import';
import {
  UserSchemaChangeJobs,
  type UserSchemaChangeRequest,
} from './user-schema-change';
import {
  UserAttributeUpdateJobs,
  type UserAttributeUpdateAnswer,
  type UserAttributeUpdateRequest,
  type UserAttributeReconcileRequest,
} from './user-attribute-update';

function secret(reference: SecretReference): Buffer {
  const path =
    reference.provider === 'file'
      ? reference.path
      : `/run/secrets/${reference.name}/${reference.key}`;
  const value = readFileSync(path);
  if (!value.length || value.length > 65536)
    throw new Error('connection-key-unavailable');
  protectSecretValue(value);
  return value;
}

/** Keep background Google access independent of browser and API process state. */
export class GoogleWorker {
  private pool?: Pool;
  private config?: DeploymentConfig;
  private redis?: WorkerRedis;
  private artifacts?: Promise<DeviceArtifactStore>;
  private steps?: Promise<JobStepFrame>;

  /** Redis for records, in-flight IDs, and events. The worker user shares the application password. */
  private cache(): WorkerRedis {
    if (this.redis) return this.redis;
    const config = this.config;
    if (!config) throw new Error('connection-store-unavailable');
    const service = config.services.redis;
    const transport = service.endpoint.tls;
    this.redis = new WorkerRedis({
      url: service.endpoint.url,
      password: secret(service.passwordSecretRef)
        .toString('utf8')
        .replace(/\r?\n$/, ''),
      tls:
        transport.mode === 'disabled'
          ? null
          : {
              servername: new URL(service.endpoint.url).hostname,
              ...(transport.mode === 'private-ca'
                ? { ca: secret(transport.caSecretRef) }
                : {}),
            },
    });
    return this.redis;
  }

  /** Load the credential key and database pool once per process. */
  private resources(): { pool: Pool; cipher: CredentialCipher } {
    let cipher: CredentialCipher;
    let config: DeploymentConfig;
    try {
      const path = process.env['CC_CONFIG_FILE'];
      if (!path) throw new Error();
      this.config ??= parseDeploymentConfig(
        JSON.parse(readFileSync(path, 'utf8')),
      );
      config = this.config;
      const google = config.googleConnection;
      if (config.phase !== 3 || !google) throw new Error();
      cipher = loadCredentialCipher(google, secret);
    } catch {
      throw new Error('connection-key-unavailable');
    }
    return { pool: this.databaseFrom(config), cipher };
  }

  /** The application database pool. One pool per process. */
  private databaseFrom(config: DeploymentConfig): Pool {
    if (!this.pool) {
      try {
        const database = config.services.applicationDatabase;
        const url = new URL(database.endpoint.url);
        const tls = database.endpoint.tls;
        this.pool = new Pool({
          host: url.hostname,
          port: Number(url.port || 5432),
          database: database.database,
          user: database.role,
          password: secret(database.passwordSecretRef)
            .toString('utf8')
            .replace(/\r?\n$/, ''),
          ssl:
            tls.mode === 'disabled'
              ? false
              : {
                  rejectUnauthorized: true,
                  checkServerIdentity: (_host, cert) =>
                    checkServerIdentity(url.hostname, cert),
                  ...(tls.mode === 'private-ca'
                    ? { ca: secret(tls.caSecretRef) }
                    : {}),
                },
          max: 4,
          connectionTimeoutMillis: 3000,
          query_timeout: 5000,
          statement_timeout: 5000,
          idle_in_transaction_session_timeout: 5000,
          application_name: 'campus-commander-google-worker',
        });
        this.pool.on('error', () => {
          /* Requests report bounded storage errors. */
        });
      } catch {
        throw new Error('connection-store-unavailable');
      }
    }
    return this.pool;
  }

  /** The deployment configuration of the worker. It opens no credential. */
  private configuration(): DeploymentConfig {
    try {
      const path = process.env['CC_CONFIG_FILE'];
      if (!path) throw new Error();
      this.config ??= parseDeploymentConfig(
        JSON.parse(readFileSync(path, 'utf8')),
      );
      return this.config;
    } catch {
      throw new Error('connection-store-unavailable');
    }
  }

  /**
   * The job step frame of the new model (design 6.2). The worker gives it the database pool, one
   * job file store under `config.artifacts.location`, and the type registry of the production
   * frame plus the device family (slice 6a scope item 2). The family registers through
   * `defineJobTypes`, so the registry holds no test type (slice 4 ruling 2). The connection
   * credential opens per round, not here.
   */
  private stepFrame(): Promise<JobStepFrame> {
    this.steps ??= (async () => {
      const config = this.configuration();
      const { pool, cipher } = this.resources();
      const store = await createJobFileStore({
        location: config.artifacts.location,
      });
      defineJobTypes(
        ...deviceJobTypes({
          database: { query: (sql, values) => pool.query(sql, values) },
          credential: cipher,
          reader: new GoogleDeviceReader(),
          publication: deferredEntityCache(() => this.cache()),
        }),
      );
      return new JobStepFrame({
        database: this.importDatabase(pool),
        store,
        types: JOB_TYPES,
      });
    })().catch((error: unknown) => {
      this.steps = undefined;
      throw error;
    });
    return this.steps;
  }

  /** One step or one batch of the new job model. Every item outcome answers 200. */
  async runJobStep(
    input: JobStepRequest,
    signal: AbortSignal,
  ): Promise<JobStepAnswer> {
    const frame = await this.stepFrame();
    return frame.run(input, signal);
  }

  async read(input: GoogleReadRequest, signal: AbortSignal) {
    const { pool, cipher } = this.resources();
    return new GoogleConnectionProvider(pool, cipher).read(input, signal);
  }

  /** Postgres publishes a full sync. A missing Redis configuration or secret only skips the cache fill. */
  async syncDevices(input: DeviceSyncRequest, signal: AbortSignal) {
    const { pool, cipher } = this.resources();
    let cache: EntityCache;
    try {
      cache = this.cache();
    } catch {
      cache = noEntityCache;
    }
    return new DeviceSync(pool, cipher, new GoogleDeviceReader(), cache).run(
      input,
      signal,
    );
  }

  /** Postgres publishes a full user sync. A missing cache only skips the Redis fill (K7). */
  async syncUsers(input: UserSyncRequest, signal: AbortSignal) {
    const { pool, cipher } = this.resources();
    let cache: EntityCache;
    try {
      cache = this.cache();
    } catch {
      cache = noEntityCache;
    }
    // The user sync reads users, and refreshes the OrgUnit hierarchy with the device reader's
    // one tree read (S1-B2). Each method is bound to its own object.
    const users = new GoogleUserReader();
    const tree = new GoogleDeviceReader();
    return new UserSync(
      pool,
      cipher,
      {
        userPages: users.userPages.bind(users),
        readOrgUnitTree: tree.readOrgUnitTree.bind(tree),
      },
      cache,
    ).run(input, signal);
  }

  /**
   * One refresh batch. The job row names its entity type, so the runner reads devices or users
   * through the reader of that type (document A section 5).
   */
  private entityReader(): EntityReader {
    return createEntityReader();
  }

  /** An entity batch requires Redis. A missing cache answers 503 so Kestra retries the batch. */
  async syncEntityBatch(input: EntitySyncBatchRequest, signal: AbortSignal) {
    const { pool, cipher } = this.resources();
    return new EntitySyncBatch(
      pool,
      cipher,
      this.entityReader(),
      this.cache(),
    ).run(input, signal);
  }

  /** The one call of a category job (design card K16, document B section 7.1). */
  async changeUserSchema(input: UserSchemaChangeRequest, signal: AbortSignal) {
    const { pool, cipher } = this.resources();
    // A missing Redis configuration only skips the schema-change publication (B section 9).
    let cache: EntityCache;
    try {
      cache = this.cache();
    } catch {
      cache = noEntityCache;
    }
    return new UserSchemaChangeJobs(pool, cipher, { cache }).run(input, signal);
  }

  /** The one run of a value job (design card K24, document B section 7.2). */
  async updateUserAttributes(
    input: UserAttributeUpdateRequest,
    signal: AbortSignal,
  ): Promise<UserAttributeUpdateAnswer> {
    const { pool, cipher } = this.resources();
    // A missing Redis configuration only skips the users feed event (B section 9).
    let cache: EntityCache;
    try {
      cache = this.cache();
    } catch {
      cache = noEntityCache;
    }
    return new UserAttributeUpdateJobs(pool, cipher, { cache }).run(
      input,
      signal,
    );
  }

  /** One read-back of one Unknown value operation (B section 7.3). */
  async reconcileUserAttributes(
    input: UserAttributeReconcileRequest,
    signal: AbortSignal,
  ): Promise<UserAttributeUpdateAnswer> {
    const { pool, cipher } = this.resources();
    let cache: EntityCache;
    try {
      cache = this.cache();
    } catch {
      cache = noEntityCache;
    }
    return new UserAttributeUpdateJobs(pool, cipher, { cache }).reconcile(
      input,
      signal,
    );
  }

  /**
   * The artifact store of the export and validation handlers (design section 4, "Worker access").
   * The worker container mounts the artifacts volume, so it imports the store module as the API
   * does.
   */
  private exportStore(pool: Pool): Promise<DeviceArtifactStore> {
    this.artifacts ??= (async () => {
      const config = this.config;
      if (!config) throw new Error('connection-store-unavailable');
      return createDeviceExportStore({
        pool,
        location: config.artifacts.location,
        backend:
          config.artifacts.kind === 'shared-filesystem'
            ? 'shared-filesystem'
            : 'local',
      });
    })().catch((error: unknown) => {
      this.artifacts = undefined;
      throw error;
    });
    return this.artifacts;
  }

  /**
   * The Drive client of one Sheet export (design section 4). The worker opens the connection
   * credential that the claim carries and mints the person's one `drive.file` token itself, so no
   * API answer ever hands a token to a job.
   */
  private async exportDrive(
    cipher: CredentialCipher,
    access: DeviceExportSheetAccess,
    signal: AbortSignal,
  ): Promise<DeviceExportSheetClient> {
    const credential = cipher.open(access.envelope, {
      recordId: access.credentialId,
      customerId: access.customerId,
      generation: access.generation,
    });
    return personDriveClient(credential, access.subject, signal);
  }

  /** One export job, from its claim to its published file or Sheet (design section 5 and 6). */
  async exportDevices(
    input: DeviceExportRequest,
    signal: AbortSignal,
  ): Promise<DeviceExportAnswer> {
    const { pool, cipher } = this.resources();
    return new DeviceExportJobs(pool, await this.exportStore(pool), {
      drive: (access, runSignal) => this.exportDrive(cipher, access, runSignal),
    }).run(input, signal);
  }

  /**
   * The database of the validation job. The refresh read stores its found devices and its missing
   * devices in one transaction (design section 6, step 10), so this port adds `transaction` to the
   * pool's query call.
   */
  private importDatabase(pool: Pool): DeviceImportDatabase {
    return {
      query: (sql, values) => pool.query(sql, values),
      transaction: async (run) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const answer = await run({
            query: (sql, values) => client.query(sql, values),
          });
          await client.query('COMMIT');
          return answer;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      },
    };
  }

  /**
   * One validation job, from its claim to its report and plan (design section 6). The store reads
   * the uploaded file through the same artifact module that the export writes with. A Drive source
   * mints the person's `drive.file` token for the subject of the job (design section 7).
   */
  async importDevices(
    input: DeviceImportRequest,
    signal: AbortSignal,
  ): Promise<DeviceImportAnswer> {
    const { pool, cipher } = this.resources();
    return new DeviceImportJobs(
      this.importDatabase(pool),
      await this.exportStore(pool),
      new GoogleDeviceReader(),
      cipher,
      {
        drive: (credential, subject, runSignal) =>
          personDriveClient(credential, subject, runSignal),
      },
    ).run(input, signal);
  }

  /**
   * One job batch of the fan-out pipeline (addendum sections 6.1 to 6.4): the claim, the input
   * file and the current version, the rounds, the versions, and the settlement. The runner uses
   * the batch size of the claim settings, never the device update setting.
   */
  async runJobBatch(
    input: JobBatchRequest,
    signal: AbortSignal,
  ): Promise<JobBatchAnswer> {
    const { pool, cipher } = this.resources();
    const store = await this.exportStore(pool);
    return new JobBatchRunner(
      this.importDatabase(pool),
      cipher,
      store,
      deferredEntityCache(() => this.cache()),
      new GoogleDeviceReader(),
    ).run(input, signal);
  }

  /**
   * The command poll of one job batch (addendum section 6.6): the current version, one GET round,
   * the settlements of command design section 4 steps 7 to 9, and one new version.
   */
  async runJobBatchPoll(
    input: JobBatchPollRequest,
    signal: AbortSignal,
  ): Promise<JobBatchPollAnswer> {
    const { pool, cipher } = this.resources();
    const store = await this.exportStore(pool);
    return new JobBatchPoll(
      this.importDatabase(pool),
      cipher,
      store,
      new GoogleDeviceReader(),
    ).run(input, signal);
  }

  /**
   * One read-back reconcile of one settled job batch (addendum section 10.4): the verify lease,
   * the input file and the current version, one GET per target item, the settlements of write
   * jobs design section 5.7, and one new version.
   */
  async reconcileJobBatch(
    input: JobBatchReconcileRequest,
    signal: AbortSignal,
  ): Promise<JobBatchReconcileAnswer> {
    const { pool, cipher } = this.resources();
    const store = await this.exportStore(pool);
    return new JobBatchReconcile(
      this.importDatabase(pool),
      cipher,
      store,
      deferredEntityCache(() => this.cache()),
      new GoogleDeviceReader(),
    ).run(input, signal);
  }

  async close() {
    await this.artifacts?.then((store) => store.close()).catch(() => undefined);
    await Promise.all([this.pool?.end(), this.redis?.close()]);
  }
}
