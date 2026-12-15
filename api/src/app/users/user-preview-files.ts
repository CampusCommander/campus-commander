import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * The write-once preview file store of the job execution design (Ruling 7 of slice 8a).
 *
 * A preview owns one folder under `{artifacts.location}/previews/{previewId}/`. A plan writes
 * `summary.json` only; a value preview writes `summary.json` and `targets[N].json` (card 8b).
 * Every path comes from a validated UUID and a known file name. Temporary files live in the
 * sibling `preview-staging` folder, so a partial file never enters the preview root. A completed
 * file links into place without replacing an existing file. PostgreSQL holds no preview row.
 */

/** The UUID pattern of the artifact store (`libs/job-files/src/lib/job-files.ts:16-17`). */
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The file name of the one summary of a preview. */
const SUMMARY_FILE = 'summary.json';

/** The file name of one target file of a value preview. N starts at 0. */
const TARGETS_FILE = /^targets(0|[1-9][0-9]{0,8})\.json$/;

/** The default cap of one preview file. */
export const USER_PREVIEW_FILE_MAX_BYTES = 4 * 1024 * 1024;

/** Another caller wrote the same preview file first. The first file stays unchanged. */
export class UserPreviewFileExistsError extends Error {
  readonly code = 'PREVIEW_FILE_EXISTS';
  constructor(path: string) {
    super(`The preview file ${path} already exists.`);
    this.name = 'UserPreviewFileExistsError';
  }
}

/** One preview file store rooted at `config.artifacts.location`. */
export class UserPreviewFiles {
  private readonly location: string;
  private prepared: Promise<void> | undefined;

  constructor(location: string) {
    // No directory work here. The API module factory builds this object at startup with no
    // deployment configuration; the first read or write validates the root.
    this.location = location;
  }

  /** The relative path of `summary.json`, used by tests and callers that name the file. */
  static summaryPath(previewId: string): string {
    assertUuid(previewId);
    return `previews/${previewId}/${SUMMARY_FILE}`;
  }

  /** The relative path of `targets[N].json`. */
  static targetsPath(previewId: string, ordinal: number): string {
    assertUuid(previewId);
    if (!Number.isSafeInteger(ordinal) || ordinal < 0)
      throw new Error('The preview target ordinal is invalid.');
    return `previews/${previewId}/targets${ordinal}.json`;
  }

  /** Write the plan summary file once. A second write of the same plan fails. */
  async writePlan(planId: string, summary: unknown): Promise<void> {
    await this.writeJson(planId, SUMMARY_FILE, summary);
  }

  /** Read the plan summary file, or null when the file does not exist. */
  async readPlan(planId: string): Promise<Record<string, unknown> | null> {
    return this.readSummary(planId);
  }

  /** Write the summary of a value preview or a plan. */
  async writeSummary(previewId: string, summary: unknown): Promise<void> {
    await this.writeJson(previewId, SUMMARY_FILE, summary);
  }

  /** Read a summary, or null when it does not exist. */
  async readSummary(
    previewId: string,
  ): Promise<Record<string, unknown> | null> {
    const value = await this.readJson(previewId, SUMMARY_FILE);
    if (value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value))
      throw new Error('The preview summary is invalid.');
    return value as Record<string, unknown>;
  }

  /** Write one target file of a value preview (card 8b reuses this method). */
  async writeTargets(
    previewId: string,
    ordinal: number,
    targets: unknown,
  ): Promise<void> {
    assertUuid(previewId);
    if (!Number.isSafeInteger(ordinal) || ordinal < 0)
      throw new Error('The preview target ordinal is invalid.');
    await this.writeJson(previewId, `targets${ordinal}.json`, targets);
  }

  /** Read one target file, or null when it does not exist (card 8b reuses this method). */
  async readTargets(previewId: string, ordinal: number): Promise<unknown> {
    assertUuid(previewId);
    if (!Number.isSafeInteger(ordinal) || ordinal < 0)
      throw new Error('The preview target ordinal is invalid.');
    return this.readJson(previewId, `targets${ordinal}.json`);
  }

  /** Write one named JSON file of a preview once. */
  async writeJson(
    previewId: string,
    name: string,
    value: unknown,
    maximumBytes = USER_PREVIEW_FILE_MAX_BYTES,
  ): Promise<void> {
    assertName(name);
    assertUuid(previewId);
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 2)
      throw new Error('The preview file size limit is invalid.');
    await this.layout();
    const folder = join(this.location, 'previews', previewId);
    await ensureFolder(join(this.location, 'previews'), 'previews');
    await ensureFolder(folder, previewId);
    const finalPath = join(folder, name);
    const content = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
    if (content.length > maximumBytes)
      throw new Error('The preview file exceeds its size limit.');
    const stagingPath = join(this.location, 'preview-staging', randomUUID());
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await open(
        stagingPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      let offset = 0;
      while (offset < content.length) {
        const { bytesWritten } = await file.write(
          content,
          offset,
          content.length - offset,
        );
        if (!bytesWritten)
          throw new Error('The preview file write made no progress.');
        offset += bytesWritten;
      }
      await file.sync();
      await file.close();
      file = undefined;
      try {
        await link(stagingPath, finalPath);
      } catch (error) {
        if (isErrno(error, 'EEXIST'))
          throw new UserPreviewFileExistsError(finalPath);
        throw error;
      }
    } finally {
      if (file !== undefined) await file.close().catch(() => undefined);
      await unlink(stagingPath).catch(() => undefined);
    }
  }

  /** Read one named JSON file of a preview, or null when the file does not exist. */
  async readJson(
    previewId: string,
    name: string,
    maximumBytes = USER_PREVIEW_FILE_MAX_BYTES,
  ): Promise<unknown> {
    assertName(name);
    assertUuid(previewId);
    await this.validateRoot();
    const finalPath = join(this.location, 'previews', previewId, name);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      try {
        file = await open(finalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return null;
        throw error;
      }
      const info = await file.stat();
      if (!info.isFile())
        throw new Error('The preview file is not a regular file.');
      if (info.size > maximumBytes)
        throw new Error('The preview file exceeds its size limit.');
      const text = await readFile(file, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > maximumBytes)
        throw new Error('The preview file exceeds its size limit.');
      return JSON.parse(text) as unknown;
    } finally {
      if (file !== undefined) await file.close().catch(() => undefined);
    }
  }

  /** Validate the location and create the two sibling folders on first use. */
  private async layout(): Promise<void> {
    if (this.prepared === undefined)
      this.prepared = this.prepare().catch((error: unknown) => {
        this.prepared = undefined;
        throw error;
      });
    await this.prepared;
  }

  private async prepare(): Promise<void> {
    await this.validateRoot();
    await ensureFolder(join(this.location, 'previews'), 'previews');
    await ensureFolder(
      join(this.location, 'preview-staging'),
      'preview-staging',
    );
  }

  private async validateRoot(): Promise<void> {
    const location = this.location;
    if (
      typeof location !== 'string' ||
      resolve(location) !== location ||
      (await lstat(location)
        .then((info) => {
          if (info.isSymbolicLink() || !info.isDirectory())
            throw new Error(
              'Preview file storage requires an absolute directory without symbolic links.',
            );
          if ((info.mode & 0o022) !== 0)
            throw new Error(
              'Preview file storage must prohibit group and public writes.',
            );
          return realpath(location);
        })
        .catch((error: unknown) => {
          if (isErrno(error, 'ENOENT')) return null;
          throw error;
        })) !== location
    )
      throw new Error(
        'Preview file storage requires an absolute directory without symbolic links.',
      );
  }
}

/** Create one folder without following a symbolic link. */
async function ensureFolder(path: string, name: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) throw error;
  }
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`The preview folder ${name} is not a directory.`);
  if ((info.mode & 0o022) !== 0)
    throw new Error('Preview folders must prohibit group and public writes.');
}

function assertUuid(value: string): void {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new Error('The preview file path needs a UUID.');
}

function assertName(value: string): void {
  if (
    typeof value !== 'string' ||
    (value !== SUMMARY_FILE && !TARGETS_FILE.test(value))
  )
    throw new Error('The preview file name is invalid.');
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === code
  );
}
