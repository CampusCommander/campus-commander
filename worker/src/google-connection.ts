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
  GoogleCategoryWriter,
  GoogleUserReader,
  GoogleUserWriter,
  personDriveClient,
  type GoogleReadRequest,
} from '@campus/google-connection';
import { createJobFileStore } from '@campus/job-files';
import { protectSecretValue } from './error-log';
import {
  JobStepFrame,
  type JobStepAnswer,
  type JobStepRequest,
} from './job-steps';
import { JOB_TYPES, defineJobTypes } from './job-types';
import { deviceJobTypes } from './device-job-types';
import { changeReportJobTypes } from './change-report-job-types';
import { createEntityReader } from './entity-reader';
import {
  WorkerRedis,
  deferredEntityCache,
  noEntityCache,
} from './entity-cache';
import { createSyncJobTypes } from './sync-job-types';
import { createDirectorySyncJobTypes } from './directory-sync-job-types';
import { userSchemaJobTypes } from './user-schema-job-types';
import { userAccountJobTypes } from './user-account-job-types';
import { userAttributeJobTypes } from './user-attribute-job-types';
import { userImportApplyJobTypes } from './user-import-apply-job-types';
import {
  exportJobTypes,
  type ExportSheetAccess,
  type ExportSheetClient,
} from './device-export-steps';
import { userExportJobTypes } from './user-export-steps';
import { importJobType } from './device-import-steps';
import { userImportJobTypes } from './user-import-steps';
import { importApplyJobType } from './device-import-apply-steps';
import type { DeviceSyncDatabase } from './device-sync';

/** The pooled query and one transaction, shared by the frame and the import. */
interface JobDatabase extends DeviceSyncDatabase {
  transaction<T>(run: (query: DeviceSyncDatabase) => Promise<T>): Promise<T>;
}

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
      // The category write type registers here too (slice 8a scope item 4). The Redis failure
      // skips the schema-change publication; it never stops the job.
      defineJobTypes(
        ...userSchemaJobTypes({
          database: { query: (sql, values) => pool.query(sql, values) },
          credential: cipher,
          writer: new GoogleCategoryWriter(),
          reader: new GoogleUserReader(),
          cache: (() => {
            try {
              return this.cache();
            } catch {
              return noEntityCache;
            }
          })(),
        }),
      );
      // The value write type registers here too (slice 8b scope item B3). The writer serves both
      // the value write and the masked read-back. The account type shares that writer (Users S4).
      const userWriter = new GoogleUserWriter();
      const userWrites = {
        database: {
          query: (sql: string, values?: unknown[]) => pool.query(sql, values),
        },
        credential: cipher,
        writer: userWriter,
        reader: userWriter,
        cache: deferredEntityCache(() => this.cache()),
      };
      defineJobTypes(
        ...userAttributeJobTypes(userWrites),
        ...userAccountJobTypes(userWrites),
        ...userImportApplyJobTypes(userWrites),
      );
      // The sync types of this family register at frame construction, so the production registry
      // holds no test type (slice 4 ruling 2, eng-lead family ruling 2). The credential cipher opens
      // lazily: a step of another family never loads the key.
      defineJobTypes(
        ...createSyncJobTypes({
          database: this.importDatabase(pool),
          cipher: {
            open: (...args) => this.resources().cipher.open(...args),
          },
          reader: createEntityReader(),
          cache: (() => {
            try {
              return this.cache();
            } catch {
              return noEntityCache;
            }
          })(),
        }),
      );
      // The directory types of this family register here (slice 7c1 Ruling 1). The credential
      // cipher opens lazily per Google call. Card 7c2 adds the category reader and the cache of
      // the user schema sync type.
      defineJobTypes(
        ...createDirectorySyncJobTypes({
          database: this.importDatabase(pool),
          cipher: {
            open: (...args) => this.resources().cipher.open(...args),
          },
          reader: new GoogleDeviceReader(),
          categories: new GoogleUserReader(),
          cache: deferredEntityCache(() => this.cache()),
        }),
      );
      // The export type of the new model registers here too (slice 9a scope item 3): the frame
      // reads the EntityCache and the Sheet write mints the person token from the step credential.
      defineJobTypes(
        ...exportJobTypes({
          database: { query: (sql, values) => pool.query(sql, values) },
          drive: (access, runSignal) =>
            this.exportDrive(cipher, access, runSignal),
        }),
      );
      // The user export type registers directly after the device export type (S5-B5, user export
      // design section 4). It reads the users at run time and writes no Sheet.
      defineJobTypes(
        ...userExportJobTypes({
          database: { query: (sql, values) => pool.query(sql, values) },
        }),
      );
      // The change report types of audit design section 8 (card 13). Neither type sets an index
      // member and neither calls Google: each reads the job files of the write jobs only.
      defineJobTypes(...changeReportJobTypes());
      // The import validation type of the new model (slice 9b scope item 3). The org unit tree read
      // of the unit check stays the reader call of design section 6, and the Drive read mints the
      // person token from the step credential. The refresh reads per-device states (ruling R6).
      const importDeviceReader = new GoogleDeviceReader();
      defineJobTypes(
        importJobType({
          database: this.importDatabase(pool),
          cipher: {
            open: (envelope, claim) =>
              this.resources().cipher.open(envelope, claim),
          },
          reader: {
            ...createEntityReader(),
            deviceStates: (...args) => importDeviceReader.deviceStates(...args),
          },
          cache: (() => {
            try {
              return this.cache();
            } catch {
              return noEntityCache;
            }
          })(),
          orgUnits: importDeviceReader,
          drive: (credential, subject, runSignal) =>
            personDriveClient(credential, subject, runSignal),
        }),
      );
      // The user import validation type registers directly after the device validation type
      // (S5-B7, user export and import design section 4). It passes no Drive client (R23).
      defineJobTypes(
        ...userImportJobTypes({
          database: this.importDatabase(pool),
          cipher: {
            open: (...args) => this.resources().cipher.open(...args),
          },
          reader: new GoogleUserReader(),
          cache: (() => {
            try {
              return this.cache();
            } catch {
              return noEntityCache;
            }
          })(),
        }),
      );
      // The import apply type of the new model (slice 9c scope item 2). It reuses the shared
      // device write handlers and owns the read-back wait of its verify step.
      defineJobTypes(
        importApplyJobType({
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

  /**
   * The Drive client of one Sheet export (design section 4). The worker opens the connection
   * credential that the claim carries and mints the person's one `drive.file` token itself, so no
   * API answer ever hands a token to a job.
   */
  private async exportDrive(
    cipher: CredentialCipher,
    access: ExportSheetAccess,
    signal: AbortSignal,
  ): Promise<ExportSheetClient> {
    const credential = cipher.open(access.envelope, {
      recordId: access.credentialId,
      customerId: access.customerId,
      generation: access.generation,
    });
    return personDriveClient(credential, access.subject, signal);
  }

  /**
   * The database of the validation job. The refresh read stores its found devices and its missing
   * devices in one transaction (design section 6, step 10), so this port adds `transaction` to the
   * pool's query call.
   */
  private importDatabase(pool: Pool): JobDatabase {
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

  async close() {
    await Promise.all([this.pool?.end(), this.redis?.close()]);
  }
}
