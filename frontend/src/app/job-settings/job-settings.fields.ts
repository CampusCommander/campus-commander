import type {
  JobSettings,
  JobSettingsState,
} from '@campus/application-contracts';
import { countText } from '../users/user-attribute-messages';

/**
 * The stored defaults of `deployment/postgres/migrations/031-job-batches.sql:109-112`.
 * The contract holds no default, so the page keeps them here (design gap 1).
 * `batchConcurrency` has no default: the installer value of the state applies instead.
 */
export const JOB_SETTINGS_DEFAULTS = {
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
} as const;

/** One field of the page, with its bounds in the unit the page shows (design gap 2). */
export interface JobSettingField {
  readonly key: keyof JobSettings;
  readonly card: 'all' | 'device' | 'quota';
  readonly label: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  /** The page unit as a multiple of the stored unit. Quota wait limit shows minutes. */
  readonly scale: number;
  /** When a change applies before the save (mockup lines 2162-2171). */
  readonly before: string;
  /** When a change applies after the save (mockup lines 2162-2171). */
  readonly after: string;
}

/** The three cards of the page (composition choice 3). */
export const JOB_SETTINGS_CARDS = [
  { id: 'all', title: 'All jobs' },
  { id: 'device', title: 'Device jobs' },
  { id: 'quota', title: 'Google quota' },
] as const;

/** The five settings in page order, with their bounds in the page unit. */
export const JOB_SETTINGS_FIELDS: readonly JobSettingField[] = [
  {
    key: 'batchConcurrency',
    card: 'all',
    label: 'Parallel batches',
    unit: 'batches',
    min: 1,
    max: 64,
    scale: 1,
    before: 'Applies when you save. Running batches continue.',
    after: 'Applies now. Running batches continue.',
  },
  {
    key: 'jobBatchSize',
    card: 'device',
    label: 'Items per job batch',
    unit: 'items',
    min: 1,
    max: 1000,
    scale: 1,
    before: 'Applies to jobs confirmed after you save.',
    after: 'Applies to jobs confirmed after this save.',
  },
  {
    key: 'googleBatchLimit',
    card: 'device',
    label: 'Items per Google request',
    unit: 'items',
    min: 1,
    max: 250,
    scale: 1,
    before: 'Applies to batches that start after you save.',
    after: 'Applies to batches that start after this save.',
  },
  {
    key: 'quotaTimeLimitSeconds',
    card: 'quota',
    label: 'Quota wait limit',
    unit: 'minutes',
    min: 1,
    max: 60,
    scale: 60,
    before: 'Applies to batches that start after you save.',
    after: 'Applies to batches that start after this save.',
  },
  {
    key: 'quotaMaxWaitSeconds',
    card: 'quota',
    label: 'Longest single wait',
    unit: 'seconds',
    min: 1,
    max: 300,
    scale: 1,
    before: 'Applies to batches that start after you save.',
    after: 'Applies to batches that start after this save.',
  },
];

export function fieldOf(key: keyof JobSettings): JobSettingField {
  const field = JOB_SETTINGS_FIELDS.find((candidate) => candidate.key === key);
  if (!field) throw new Error(`No field for ${key}.`);
  return field;
}

/**
 * The value that a save body sends for an unchanged field. `batchConcurrency` stays null in
 * installer mode. The other four fall back to `effective` when no revision exists.
 */
export function savedStored(
  state: JobSettingsState,
  key: keyof JobSettings,
): number | null {
  if (key === 'batchConcurrency')
    return state.settings?.batchConcurrency ?? null;
  return state.settings?.[key] ?? state.effective[key];
}

/**
 * The saved value that the contract always holds as a number. Only `batchConcurrency` may be
 * null, and an unchanged `batchConcurrency` stays null in the save body.
 */
export function savedNumber(
  state: JobSettingsState,
  key: Exclude<keyof JobSettings, 'batchConcurrency'>,
): number {
  return savedStored(state, key) ?? state.effective[key];
}

/** The value that applies now, in the stored unit. Installer mode gives the installer value. */
export function appliedStored(
  state: JobSettingsState,
  key: keyof JobSettings,
): number {
  if (key === 'batchConcurrency')
    return state.settings?.batchConcurrency ?? state.installerBatchConcurrency;
  return state.settings?.[key] ?? state.effective[key];
}

/** A stored value in the unit that the page shows. */
export function pageValue(stored: number, field: JobSettingField): number {
  return stored / field.scale;
}

/** A value with thousands separators and at most two decimals (design gap 3). */
export function valueText(value: number): string {
  return countText(Number(value.toFixed(2)));
}

/** The text of an input, which holds digits without separators and at most two decimals. */
export function inputText(value: number): string {
  return String(Number(value.toFixed(2)));
}

/** The start hint of one field (notes, composition choice 6). */
export function hintText(
  field: JobSettingField,
  installerValue: number,
): string {
  const defaultValue =
    field.key === 'batchConcurrency'
      ? installerValue
      : JOB_SETTINGS_DEFAULTS[field.key] / field.scale;
  const bounds = `${countText(field.min)} to ${countText(field.max)}`;
  const source =
    field.key === 'batchConcurrency' ? ', set by the installer' : '';
  return `${bounds} · Default ${countText(defaultValue)}${source}`;
}

/** The error text of a field that is empty, out of bounds, or not digits (notes, line 186). */
export function rangeErrorText(field: JobSettingField): string {
  return `Enter ${countText(field.min)} to ${countText(field.max)}.`;
}

/** The end hint of a changed field (notes, composition choice 7). */
export function changedText(field: JobSettingField, savedPage: number): string {
  return `Changed from ${valueText(savedPage)}. ${field.before}`;
}
