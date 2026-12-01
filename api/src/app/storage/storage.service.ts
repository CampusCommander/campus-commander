import {
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { storeJsonDocument } from './json-artifact';
import { startArtifactPurge } from './purge-timer';

interface ArtifactManifest {
  artifactId: string;
  attemptId: string;
  schemaVersion: number;
  expectedSizeBytes: number;
  expectedSha256: string;
}
interface ArtifactStreamManifest {
  artifactId?: string;
  attemptId?: string;
  schemaVersion: number;
  /** The largest accepted file. The store stops above it and removes the partial file. */
  maxBytes: number;
  /** The number of days to keep the artifact. The store computes `retentionUntil`. */
  retentionDays?: number;
  retentionUntil?: string | null;
}
interface ArtifactDescriptor {
  artifactId: string;
  attemptId: string;
  schemaVersion: number;
  sizeBytes: number;
  sha256: string;
}
interface ArtifactStore {
  checkHealth(): Promise<boolean>;
  stage(
    manifest: ArtifactManifest,
    source: Buffer[],
  ): Promise<ArtifactDescriptor>;
  stageStream(
    manifest: ArtifactStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<ArtifactDescriptor>;
  /** Stage one stream inside the caller's transaction, and answer its ready descriptor. */
  stageStreamWithin(
    client: QueryClient,
    manifest: ArtifactStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<ArtifactDescriptor>;
  /** Remove the attempt file of a stage whose caller's transaction rolled back. */
  discardStaged(manifest: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
  publish(manifest: ArtifactDescriptor): Promise<unknown>;
  openRead(artifactId: string): Promise<AsyncIterable<Buffer>>;
  /** Read one artifact on the caller's transaction client, so a long load borrows no client. */
  openReadWithin(
    client: QueryClient,
    artifactId: string,
  ): Promise<AsyncIterable<Buffer>>;
  remove(manifest: { artifactId: string; attemptId: string }): Promise<boolean>;
  /** Remove each artifact whose retention passed. Returns the number removed. */
  purgeExpired(): Promise<number>;
  close(): Promise<void>;
}
interface QueryClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}
interface StorageModule {
  createArtifactStore(options: {
    pool: Pool;
    root: string;
    backend: string;
  }): Promise<ArtifactStore>;
}

/** One stored upload, with the size and the digest that the store computed while it wrote. */
export interface StagedUpload {
  artifactId: string;
  attemptId: string;
  sizeBytes: number;
  sha256: string;
}

/** One artifact that a caller staged inside its own transaction. */
export interface StagedArtifact {
  artifactId: string;
  attemptId: string;
  sizeBytes: number;
  sha256: string;
}

/** The largest uploaded file. The edge refuses above it, and the store refuses a second time. */
const UPLOAD_MAX_BYTES = 1_073_741_824;

/** The upload and the export file stay for 30 days (design section 4). */
const FILE_RETENTION_DAYS = 30;

@Injectable()
export class StorageService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private store?: Promise<ArtifactStore>;
  private stopPurge?: () => void;
  private readonly configuration: ConfigurationService;
  private readonly database: DatabaseService;

  constructor(configuration: ConfigurationService, database: DatabaseService) {
    this.configuration = configuration;
    this.database = database;
  }

  private connection() {
    this.store ??= (async () => {
      const config = this.configuration.deployment;
      if (!config) throw new Error('Storage is not configured.');
      const url = pathToFileURL(
        resolve(process.cwd(), 'deployment/storage/index.mjs'),
      ).href;
      const module = (await import(
        /* webpackIgnore: true */ url
      )) as StorageModule;
      return module.createArtifactStore({
        pool: this.database.connection,
        root: config.artifacts.location,
        backend:
          config.artifacts.kind === 'shared-filesystem'
            ? 'shared-filesystem'
            : 'local',
      });
    })().catch((error: unknown) => {
      this.store = undefined;
      throw error;
    });
    return this.store;
  }

  async healthy() {
    return (await this.connection()).checkHealth();
  }

  /** Store one JSON document as an artifact and publish it. Returns the artifact ID. */
  async storeJson(document: unknown): Promise<string> {
    return storeJsonDocument(await this.connection(), document);
  }

  /**
   * Stage and publish one JSON document inside the caller's transaction (design section 7,
   * "Bounded serialization"). The caller's client carries the artifact row, so an Execute that
   * holds the plan lock never borrows a second pool connection. The store computes the size and
   * the SHA-256 while it writes, so the document never exists as one string.
   */
  async storeJsonStreamWithin(
    client: QueryClient,
    source: AsyncIterable<Buffer>,
    maxBytes: number,
  ): Promise<StagedArtifact> {
    const store = await this.connection();
    return store.stageStreamWithin(
      client,
      { schemaVersion: 1, maxBytes },
      source,
    );
  }

  /** Remove the attempt file of a stage whose transaction rolled back. */
  async discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean> {
    return (await this.connection()).discardStaged(descriptor);
  }

  /**
   * Stream one published artifact (design section 4). The iterable owns its file handle, and a
   * missing or unreadable artifact rejects before the caller writes an answer.
   */
  async openRead(artifactId: string): Promise<AsyncIterable<Buffer>> {
    return (await this.connection()).openRead(artifactId);
  }

  /**
   * Stream one published artifact on the caller's transaction client. A loader that holds a
   * transaction borrows no second pool connection, so concurrent cold reads cannot starve the
   * application pool while they wait for one job.
   */
  async openReadWithin(
    client: QueryClient,
    artifactId: string,
  ): Promise<AsyncIterable<Buffer>> {
    return (await this.connection()).openReadWithin(client, artifactId);
  }

  /**
   * Stage and publish one uploaded file (design section 4). The store computes the size and the
   * SHA-256 while it writes, so the caller never holds the file. The staged file stays 30 days,
   * unless the caller discards it first.
   */
  async stageUpload(source: AsyncIterable<Buffer>): Promise<StagedUpload> {
    const store = await this.connection();
    const descriptor = await store.stageStream(
      {
        schemaVersion: 1,
        maxBytes: UPLOAD_MAX_BYTES,
        retentionDays: FILE_RETENTION_DAYS,
      },
      source,
    );
    await store.publish(descriptor);
    return descriptor;
  }

  /** Remove one staged upload that a refused request leaves behind. */
  async discardUpload(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<unknown> {
    return (await this.connection()).remove(descriptor);
  }

  async check(correlationId: string) {
    const store = await this.connection();
    const bytes = Buffer.from(
      `Campus Commander synthetic artifact ${correlationId}\n`,
    );
    const manifest = {
      artifactId: randomUUID(),
      attemptId: randomUUID(),
      schemaVersion: 1,
      expectedSizeBytes: bytes.length,
      expectedSha256: createHash('sha256').update(bytes).digest('hex'),
    };
    let staged = false;
    let failure: unknown;
    try {
      const descriptor = await store.stage(manifest, [bytes]);
      staged = true;
      await store.publish(descriptor);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await store.openRead(manifest.artifactId)) {
        size += chunk.length;
        if (size > 1024)
          throw new Error('The artifact exceeded its size limit.');
        chunks.push(chunk);
      }
      if (!Buffer.concat(chunks).equals(bytes))
        throw new Error('Artifact verification failed.');
    } catch (error) {
      failure = error;
    }
    try {
      if (staged) {
        await this.database.connection.query(
          'UPDATE cc.artifacts SET active=false WHERE id=$1 AND attempt_id=$2 AND reference_count=0',
          [manifest.artifactId, manifest.attemptId],
        );
      }
      const removed = await store.remove(manifest);
      if (staged && !removed)
        throw new Error('Synthetic artifact cleanup failed.');
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  }

  async onApplicationShutdown() {
    this.stopPurge?.();
    await (await this.store?.catch(() => undefined))?.close();
  }

  onApplicationBootstrap(): void {
    this.stopPurge = startArtifactPurge(() => this.purge());
  }

  /** Remove each artifact whose retention passed. A failed sweep waits for the next hour. */
  private async purge() {
    try {
      const store = await this.connection();
      await store.purgeExpired();
    } catch {
      // The next hourly sweep retries an unavailable store or database.
    }
  }
}
