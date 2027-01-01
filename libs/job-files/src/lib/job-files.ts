import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { ReadStream, Stats } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * The job file store of the job execution pattern (design section 5).
 * Every file sits under `{artifacts.location}/jobs` in a known path, every file is written once,
 * and no call removes a file of the job root. Temporary files live in the sibling `job-staging`
 * folder and never enter the job root.
 */

/** The UUID pattern of the artifact store (`deployment/storage/index.mjs:6-7`). */
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A canonical decimal without a leading zero, at most 9 digits. */
const NUMBER = /^(?:0|[1-9][0-9]{0,8})$/;

/** A canonical decimal without a leading zero, at most 9 digits, at least 1. */
const ROUND = /^(?:[1-9][0-9]{0,8})$/;

const BATCH_FILE = /^batch(0|[1-9][0-9]{0,8})\.json$/;
const BATCH_RESULTS_FILE = /^batchResults(0|[1-9][0-9]{0,8})\.json$/;
const BATCH_RESULTS_ROUND_FILE =
  /^batchResults(0|[1-9][0-9]{0,8})\.round([1-9][0-9]{0,8})\.json$/;

const JOB_CONFIG_FILE = 'jobConfig.json';
const RESULTS_FILE = 'results.json';
const EXPORT_FILE = 'export.csv';
const REPORT_FILE = 'report.json';
const STEP_INDEX_FILE = 'index.json';
/** The uploaded import source of a job, under the 1 GiB cap (owner answer 1, card 9b ruling 1). */
const UPLOAD_FILE = 'upload.csv';
/** The change counts and names of the users of a change job (S5-B6 decision of the eng-lead). */
const IMPORT_USERS_FILE = 'importUsers.json';
/** The rows that do not run of one change job (card S5-B8 scope 5). */
const IMPORT_NOT_RUN_FILE = 'importNotRun.json';

/**
 * The step names of design section 7.1, including `selectStale` for the stale selection of an
 * import validation (design 7.2 row `deviceImportValidate`, dated note) and `readEntityChanges`
 * for the change report (audit design section 8). One fixed list refuses every other folder name.
 */
export const JOB_STEP_NAMES = [
  'split',
  'updateApiData',
  'fetchFromApi',
  'listFromApi',
  'verifyApiData',
  'issueCommands',
  'pollCommands',
  'readSource',
  'selectStale',
  'validateRows',
  'buildExport',
  'aggregateDataset',
  'readEntityChanges',
  'updateEntityCache',
  'updateEntityCacheAggregate',
  'writeSheet',
  'finalize',
] as const;

export type JobStepName = (typeof JOB_STEP_NAMES)[number];

const STEP_NAMES: ReadonlySet<string> = new Set(JOB_STEP_NAMES);

/** One stored path of design section 5.1, with the parts that its name holds. */
export type JobFileParts =
  | { kind: 'config'; jobId: string }
  | {
      kind: 'batch';
      jobId: string;
      executionId: string;
      step: JobStepName;
      n: number;
    }
  | {
      kind: 'batch-results';
      jobId: string;
      executionId: string;
      step: JobStepName;
      n: number;
    }
  | {
      kind: 'batch-results-round';
      jobId: string;
      executionId: string;
      step: JobStepName;
      n: number;
      r: number;
    }
  | {
      kind: 'step-index';
      jobId: string;
      executionId: string;
      step: JobStepName;
    }
  | { kind: 'results'; jobId: string; executionId: string }
  | { kind: 'export'; jobId: string; executionId: string }
  | { kind: 'report'; jobId: string; executionId: string }
  | { kind: 'upload'; jobId: string }
  | { kind: 'import-users'; jobId: string }
  | { kind: 'import-not-run'; jobId: string };

/** The measured bytes of one written file. */
export interface JobFileDescriptor {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface JobFileStore {
  write(
    path: string,
    source: Uint8Array | AsyncIterable<Uint8Array>,
    maxBytes: number,
  ): Promise<JobFileDescriptor>;
  writeJson(
    path: string,
    value: unknown,
    maxBytes: number,
  ): Promise<JobFileDescriptor>;
  openRead(path: string): Promise<ReadStream>;
  readJson(path: string, maxBytes: number): Promise<unknown>;
  exists(path: string): Promise<boolean>;
}

export interface JobFileStoreOptions {
  /** The artifacts directory of the deployment configuration. */
  location: string;
}

/** A path that a caller asks to write twice. The first bytes stay unchanged. */
export class JobFileExistsError extends Error {
  readonly code = 'JOB_FILE_EXISTS';
  constructor(
    message = 'The job file already exists.',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'JobFileExistsError';
  }
}

/** A read of a job file that does not exist. */
export class JobFileNotFoundError extends Error {
  readonly code = 'JOB_FILE_NOT_FOUND';
  constructor(message = 'The job file does not exist.') {
    super(message);
    this.name = 'JobFileNotFoundError';
  }
}

/** A relative path that is not one of the accepted forms of design section 5.1. */
export class JobFilePathError extends Error {
  readonly code = 'JOB_FILE_PATH_INVALID';
  constructor(message = 'The job file path is invalid.') {
    super(message);
    this.name = 'JobFilePathError';
  }
}

function identity(value: string): string {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new JobFilePathError('The job file identity is invalid.');
  return value;
}

function number(value: number, pattern: RegExp, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || !pattern.test(String(value)))
    throw new JobFilePathError(`The job file ${what} is invalid.`);
  return value;
}

function step(value: string): JobStepName {
  if (!STEP_NAMES.has(value))
    throw new JobFilePathError('The job step name is invalid.');
  return value as JobStepName;
}

/** `{jobId}/jobConfig.json` */
export function jobConfigPath(jobId: string): string {
  return `${identity(jobId)}/${JOB_CONFIG_FILE}`;
}

/** `{jobId}/{executionId}/{stepName}/batch[N].json` */
export function batchPath(
  jobId: string,
  executionId: string,
  stepName: JobStepName,
  n: number,
): string {
  return `${identity(jobId)}/${identity(executionId)}/${step(stepName)}/batch${number(n, NUMBER, 'batch number')}.json`;
}

/** `{jobId}/{executionId}/{stepName}/batchResults[N].json` */
export function batchResultsPath(
  jobId: string,
  executionId: string,
  stepName: JobStepName,
  n: number,
): string {
  return `${identity(jobId)}/${identity(executionId)}/${step(stepName)}/batchResults${number(n, NUMBER, 'batch number')}.json`;
}

/** `{jobId}/{executionId}/{stepName}/batchResults[N].round[R].json` */
export function batchResultsRoundPath(
  jobId: string,
  executionId: string,
  stepName: JobStepName,
  n: number,
  r: number,
): string {
  return `${identity(jobId)}/${identity(executionId)}/${step(stepName)}/batchResults${number(n, NUMBER, 'batch number')}.round${number(r, ROUND, 'round number')}.json`;
}

/** `{jobId}/{executionId}/{stepName}/index.json`, the per-step index that `finalize` writes once. */
export function stepIndexPath(
  jobId: string,
  executionId: string,
  stepName: JobStepName,
): string {
  return `${identity(jobId)}/${identity(executionId)}/${step(stepName)}/${STEP_INDEX_FILE}`;
}

/** `{jobId}/{executionId}/results.json` */
export function resultsPath(jobId: string, executionId: string): string {
  return `${identity(jobId)}/${identity(executionId)}/${RESULTS_FILE}`;
}

/** `{jobId}/{executionId}/export.csv` (export types only) */
export function exportPath(jobId: string, executionId: string): string {
  return `${identity(jobId)}/${identity(executionId)}/${EXPORT_FILE}`;
}

/** `{jobId}/{executionId}/report.json` (change report types only) */
export function reportPath(jobId: string, executionId: string): string {
  return `${identity(jobId)}/${identity(executionId)}/${REPORT_FILE}`;
}

/**
 * `{jobId}/upload.csv`, the uploaded import source of one job (card 9b ruling 1). The route writes
 * it once, before the job starts, and `readSource` reads it.
 */
export function uploadPath(jobId: string): string {
  return `${identity(jobId)}/${UPLOAD_FILE}`;
}

/**
 * `{jobId}/importUsers.json`, the per-user change count and name of one change job. S5-B8 writes
 * it before `jobConfig.json` and the job rows read it for their totals and pages.
 */
export function importUsersPath(jobId: string): string {
  return `${identity(jobId)}/${IMPORT_USERS_FILE}`;
}

/**
 * `{jobId}/importNotRun.json`, the rows that do not run of one change job (card S5-B8). S5-B8
 * writes it before `jobConfig.json`, and the `not-run` view of the validation report reads it
 * through the change job. The change job routes never name it.
 */
export function importNotRunPath(jobId: string): string {
  return `${identity(jobId)}/${IMPORT_NOT_RUN_FILE}`;
}

/**
 * Read one stored relative path of design section 5.1. The accepted forms are the only ones
 * that a store call accepts. Every other form throws `JobFilePathError`.
 */
export function parseJobFilePath(relative: string): JobFileParts {
  if (typeof relative !== 'string' || relative.length === 0)
    throw new JobFilePathError();
  if (
    relative.startsWith('/') ||
    relative.includes('\\') ||
    relative.includes('\0')
  )
    throw new JobFilePathError();
  const segments = relative.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  )
    throw new JobFilePathError();
  if (segments.length === 2) {
    if (segments[1] === JOB_CONFIG_FILE)
      return { kind: 'config', jobId: identity(segments[0]) };
    // The uploaded import source of one job (card 9b ruling 1). Every other two-segment name
    // stays refused.
    if (segments[1] === UPLOAD_FILE)
      return { kind: 'upload', jobId: identity(segments[0]) };
    if (segments[1] === IMPORT_USERS_FILE)
      return { kind: 'import-users', jobId: identity(segments[0]) };
    if (segments[1] === IMPORT_NOT_RUN_FILE)
      return { kind: 'import-not-run', jobId: identity(segments[0]) };
    throw new JobFilePathError();
  }
  if (segments.length === 3) {
    const jobId = identity(segments[0]);
    const executionId = identity(segments[1]);
    if (segments[2] === RESULTS_FILE)
      return { kind: 'results', jobId, executionId };
    if (segments[2] === EXPORT_FILE)
      return { kind: 'export', jobId, executionId };
    if (segments[2] === REPORT_FILE)
      return { kind: 'report', jobId, executionId };
    throw new JobFilePathError();
  }
  if (segments.length === 4) {
    const jobId = identity(segments[0]);
    const executionId = identity(segments[1]);
    const stepName = step(segments[2]);
    const name = segments[3];
    if (name === STEP_INDEX_FILE)
      return { kind: 'step-index', jobId, executionId, step: stepName };
    const round = BATCH_RESULTS_ROUND_FILE.exec(name);
    if (round)
      return {
        kind: 'batch-results-round',
        jobId,
        executionId,
        step: stepName,
        n: Number(round[1]),
        r: Number(round[2]),
      };
    const results = BATCH_RESULTS_FILE.exec(name);
    if (results)
      return {
        kind: 'batch-results',
        jobId,
        executionId,
        step: stepName,
        n: Number(results[1]),
      };
    const batch = BATCH_FILE.exec(name);
    if (batch)
      return {
        kind: 'batch',
        jobId,
        executionId,
        step: stepName,
        n: Number(batch[1]),
      };
    throw new JobFilePathError();
  }
  throw new JobFilePathError();
}

function systemCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function detailsOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (systemCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** Create one folder with mode `0700` when it is missing, and check what the name holds. */
async function createFolder(path: string): Promise<void> {
  const existing = await detailsOf(path);
  if (!existing) {
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
      if (systemCode(error) !== 'EEXIST') throw error;
    });
  }
  const details = await detailsOf(path);
  if (!details || !details.isDirectory() || details.isSymbolicLink())
    throw new Error('The job file folder is not a directory.');
  if ((details.mode & 0o022) !== 0)
    throw new Error(
      'The job file folder must prohibit group and public writes.',
    );
}

/** Create one folder of a stored path when it is missing, and refuse a link in its place. */
async function ensureFolder(path: string): Promise<void> {
  const existing = await detailsOf(path);
  if (!existing) {
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
      if (systemCode(error) !== 'EEXIST') throw error;
    });
  }
  const details = await detailsOf(path);
  if (!details || !details.isDirectory() || details.isSymbolicLink())
    throw new Error('The job file folder is not a directory.');
}

/** The same two checks without the create, for the folders of one stored path. */
async function checkFolder(path: string): Promise<boolean> {
  const details = await detailsOf(path);
  if (!details) return false;
  if (!details.isDirectory() || details.isSymbolicLink())
    throw new Error('The job file folder is not a directory.');
  return true;
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function* chunksOf(
  source: Uint8Array | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  for await (const chunk of source) yield chunk;
}

export async function createJobFileStore(
  options: JobFileStoreOptions,
): Promise<JobFileStore> {
  const location = options?.location;
  if (
    typeof location !== 'string' ||
    resolve(location) !== location ||
    (await realpath(location)) !== location
  )
    throw new Error(
      'Job file storage requires an absolute directory without symbolic links.',
    );
  const root = await open(
    location,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await root.stat();
    if (!stat.isDirectory() || (stat.mode & 0o022) !== 0)
      throw new Error(
        'Job file storage must prohibit group and public writes.',
      );
  } finally {
    await root.close();
  }
  const jobRoot = join(location, 'jobs');
  const stagingRoot = join(location, 'job-staging');
  await createFolder(jobRoot);
  await createFolder(stagingRoot);

  async function parents(relative: string): Promise<string[]> {
    // The parse runs first, so no folder or file exists for a refused path.
    parseJobFilePath(relative);
    return relative.split('/').slice(0, -1);
  }

  async function store(
    relative: string,
    source: Uint8Array | AsyncIterable<Uint8Array>,
    maxBytes: number,
  ): Promise<JobFileDescriptor> {
    const folders = await parents(relative);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw new Error('The job file size limit is invalid.');
    let current = jobRoot;
    for (const folder of folders) {
      current = join(current, folder);
      await ensureFolder(current);
    }
    const finalPath = join(jobRoot, relative);
    const folderPath = join(jobRoot, ...folders);
    const stagingPath = join(stagingRoot, randomUUID());
    let file: FileHandle | undefined;
    try {
      file = await open(
        stagingPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of chunksOf(source)) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > maxBytes)
          throw new Error('The job file exceeds its size limit.');
        hash.update(bytes);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesWritten } = await file.write(
            bytes,
            offset,
            bytes.length - offset,
          );
          if (!bytesWritten)
            throw new Error('The job file write made no progress.');
          offset += bytesWritten;
        }
      }
      const sha256 = hash.digest('hex');
      await file.chmod(0o400);
      await file.sync();
      await file.close();
      file = undefined;
      try {
        await link(stagingPath, finalPath);
      } catch (error) {
        if (systemCode(error) === 'EEXIST')
          throw new JobFileExistsError(undefined, { cause: error });
        throw error;
      }
      await syncDirectory(folderPath);
      await unlink(stagingPath);
      return { path: relative, sizeBytes: size, sha256 };
    } catch (error) {
      await file?.close().catch(() => undefined);
      await unlink(stagingPath).catch(() => undefined);
      throw error;
    }
  }

  async function openStored(relative: string) {
    const folders = await parents(relative);
    let current = jobRoot;
    for (const folder of folders) {
      current = join(current, folder);
      if (!(await checkFolder(current))) throw new JobFileNotFoundError();
    }
    const finalPath = join(jobRoot, relative);
    let file;
    try {
      file = await open(finalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (systemCode(error) === 'ENOENT') throw new JobFileNotFoundError();
      throw error;
    }
    const details = await file.stat();
    if (!details.isFile()) {
      await file.close();
      throw new Error('The job file is not a regular file.');
    }
    return file;
  }

  return {
    write: store,
    async writeJson(relative, value, maxBytes) {
      // The parse runs first, so a refused path creates no folder or file.
      parseJobFilePath(relative);
      const text = JSON.stringify(value);
      // JSON.stringify answers undefined for a value that is not JSON. The newline would turn
      // that result into the valid-looking bytes `undefined\n`, published at a write-once path.
      if (text === undefined)
        throw new TypeError('The job file value is not JSON.');
      return store(relative, Buffer.from(`${text}\n`, 'utf8'), maxBytes);
    },
    async openRead(relative) {
      const file = await openStored(relative);
      return file.createReadStream({ start: 0, autoClose: true });
    },
    async readJson(relative, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
        throw new Error('The job file size limit is invalid.');
      const file = await openStored(relative);
      try {
        const details = await file.stat();
        if (details.size > maxBytes)
          throw new Error('The job file exceeds its size limit.');
        const bytes = await file.readFile();
        if (bytes.length > maxBytes)
          throw new Error('The job file exceeds its size limit.');
        return JSON.parse(bytes.toString('utf8'));
      } finally {
        await file.close();
      }
    },
    async exists(relative) {
      const folders = await parents(relative);
      let current = jobRoot;
      for (const folder of folders) {
        current = join(current, folder);
        if (!(await checkFolder(current))) return false;
      }
      const details = await detailsOf(join(jobRoot, relative));
      if (!details) return false;
      if (!details.isFile() || details.isSymbolicLink())
        throw new Error('The job file is not a regular file.');
      return true;
    },
  };
}
