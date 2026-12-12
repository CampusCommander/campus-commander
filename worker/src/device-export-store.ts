import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';

/**
 * The store client of the export worker (design section 4, "Worker access"). The worker imports
 * the store module as the API does (`api/src/app/storage/storage.service.ts`), because its
 * container mounts the artifacts volume (`docker-compose.yml`). The handler sees only the three
 * calls it makes, so a test supplies a fake store.
 */

/** One streamed stage. The size and the digest are computed while the chunks arrive. */
export interface DeviceExportStreamManifest {
  /** The payload version of the file. */
  schemaVersion: number;
  /** The largest accepted file. The store stops above it and removes the partial file. */
  maxBytes: number;
}

export interface DeviceExportDescriptor {
  artifactId: string;
  attemptId: string;
  schemaVersion: number;
  sizeBytes: number;
  sha256: string;
  /** The file never expires (design section 5.2), so the finish records a null expiry. */
  expiresAt: string | null;
}

export interface DeviceExportStore {
  stageStream(
    manifest: DeviceExportStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<DeviceExportDescriptor>;
  publish(descriptor: DeviceExportDescriptor): Promise<unknown>;
  remove(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * One stored artifact that the worker reads. The validation job streams its uploaded file through
 * this call (design section 6).
 */
export interface DeviceArtifactReader {
  openRead(artifactId: string): Promise<AsyncIterable<Uint8Array>>;
}

/** The store of a process that both writes export files and reads uploaded files. */
export interface DeviceArtifactStore
  extends DeviceExportStore,
    DeviceArtifactReader {
  /**
   * Stage one JSON stream inside the caller's database transaction, with a null retention
   * (design section 5.2). The caller removes the file of a rolled-back attempt with
   * `discardStaged`.
   */
  stageStreamWithin(
    client: DeviceArtifactTransactionClient,
    manifest: DeviceExportStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<DeviceArtifactDescriptor>;
  /** Remove the attempt file of a stage whose transaction rolled back. */
  discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
}

/** One staged artifact identity and its measured bytes. */
export interface DeviceArtifactDescriptor {
  artifactId: string;
  attemptId: string;
  sizeBytes: number;
  sha256: string;
}

/** The client call of the caller's transaction, as the storage module uses it. */
export interface DeviceArtifactTransactionClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** One decision of the caller's transaction. */
export type DeviceArtifactTransaction = <T>(
  run: (client: DeviceArtifactTransactionClient) => Promise<T>,
) => Promise<T>;

interface ArtifactStore {
  stageStream(
    manifest: DeviceExportStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<Omit<DeviceExportDescriptor, 'expiresAt'>>;
  stageStreamWithin(
    client: DeviceArtifactTransactionClient,
    manifest: DeviceExportStreamManifest,
    source: AsyncIterable<Buffer>,
  ): Promise<DeviceArtifactDescriptor>;
  publish(descriptor: unknown): Promise<unknown>;
  remove(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
  discardStaged(descriptor: {
    artifactId: string;
    attemptId: string;
  }): Promise<boolean>;
  openRead(artifactId: string): Promise<AsyncIterable<Uint8Array>>;
  close(): Promise<void>;
}

interface StorageModule {
  createArtifactStore(options: {
    pool: Pool;
    root: string;
    backend: string;
  }): Promise<ArtifactStore>;
}

export interface DeviceExportStoreOptions {
  pool: Pool;
  /** The artifacts directory of the deployment configuration. */
  location: string;
  backend: string;
}

/**
 * The store of one worker process. The file never expires, so the stage and the finish record a
 * null expiry (design section 5.2).
 */
export async function createDeviceExportStore(
  options: DeviceExportStoreOptions,
): Promise<DeviceArtifactStore> {
  const url = pathToFileURL(
    resolve(process.cwd(), 'deployment/storage/index.mjs'),
  ).href;
  const module = (await import(/* webpackIgnore: true */ url)) as StorageModule;
  const store = await module.createArtifactStore({
    pool: options.pool,
    root: options.location,
    backend: options.backend,
  });
  return {
    async stageStream(manifest, source) {
      const descriptor = await store.stageStream(manifest, source);
      return { ...descriptor, expiresAt: null };
    },
    publish: (descriptor) => store.publish(descriptor),
    remove: (descriptor) => store.remove(descriptor),
    stageStreamWithin: (client, manifest, source) =>
      // A result version that a later publish replaces keeps a null retention too, because no
      // retention exists (design section 5.2).
      store.stageStreamWithin(client, manifest, source),
    discardStaged: (descriptor) => store.discardStaged(descriptor),
    openRead: (artifactId) => store.openRead(artifactId),
    close: () => store.close(),
  };
}
