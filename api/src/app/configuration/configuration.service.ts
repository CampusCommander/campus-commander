import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  parseDeploymentConfig,
  type DeploymentConfig,
  type SecretReference,
} from 'deployment';
import { readFileSync } from 'node:fs';
import { protectSecretValue } from '../error-log';

/**
 * Parse the installer batch concurrency. An unset variable answers null, so the SQL uses a saved
 * revision or 4 (migration 031). Any other value stops the API start.
 */
export function parseInstallerBatchConcurrency(
  value: string | undefined,
): number | null {
  if (value === undefined) return null;
  const valid = /^[1-9][0-9]*$/.test(value);
  const parsed = valid ? Number(value) : Number.NaN;
  if (!valid || parsed < 1 || parsed > 64)
    throw new Error('The installer batch concurrency is invalid.');
  return parsed;
}

@Injectable()
export class ConfigurationService {
  readonly deployment: DeploymentConfig | undefined;
  readonly jobBatchConcurrency: number | null;

  constructor() {
    const path = process.env['CC_CONFIG_FILE'];
    this.deployment = path
      ? parseDeploymentConfig(JSON.parse(readFileSync(path, 'utf8')))
      : undefined;
    this.jobBatchConcurrency = parseInstallerBatchConcurrency(
      process.env['CC_JOB_BATCH_CONCURRENCY'],
    );
  }

  get auth() {
    const auth = this.deployment?.applicationAuth;
    if (!auth)
      throw new ServiceUnavailableException(
        'Application sign-in is not configured.',
      );
    return auth;
  }

  secret(reference: SecretReference): Buffer {
    const path =
      reference.provider === 'file'
        ? reference.path
        : `/run/secrets/${reference.name}/${reference.key}`;
    const value = readFileSync(path);
    if (!value.length || value.length > 65536)
      throw new Error('Invalid secret file size.');
    protectSecretValue(value);
    return value;
  }
}
