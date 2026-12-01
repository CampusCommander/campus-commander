import {
  jobSettingsSchema,
  jobSettingsStateSchema,
  type JobSettings,
  type JobSettingsState,
} from '@campus/application-contracts';
import {
  JOB_SETTINGS_DEFAULTS,
  JOB_SETTINGS_FIELDS,
  appliedStored,
  changedText,
  fieldOf,
  hintText,
  inputText,
  pageValue,
  rangeErrorText,
  savedNumber,
  savedStored,
  valueText,
} from './job-settings.fields';

const fresh = (overrides: Partial<JobSettingsState> = {}): JobSettingsState =>
  jobSettingsStateSchema.parse({
    customerId: 'C0123456',
    revision: 0,
    lastRequestId: null,
    settings: null,
    effective: {
      batchConcurrency: 4,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 900,
      quotaMaxWaitSeconds: 60,
    },
    installerBatchConcurrency: 4,
    lastChange: null,
    ...overrides,
  });

const withSetting = (key: keyof JobSettings, value: number): JobSettings => ({
  batchConcurrency: 4,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
  [key]: value,
});

it('holds the stored defaults of the job batch migration', () => {
  expect(JOB_SETTINGS_DEFAULTS).toEqual({
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  });
  // The defaults reach the contract in the stored unit, as the migration sets them.
  expect(
    jobSettingsSchema.parse({
      batchConcurrency: null,
      ...JOB_SETTINGS_DEFAULTS,
    }),
  ).toEqual({ batchConcurrency: null, ...JOB_SETTINGS_DEFAULTS });
});

describe.each(JOB_SETTINGS_FIELDS)(
  '$label holds its bounds in the page unit',
  (field) => {
    it('accepts each bound in the stored unit', () => {
      for (const bound of [field.min, field.max]) {
        expect(
          jobSettingsSchema.safeParse(
            withSetting(field.key, bound * field.scale),
          ).success,
        ).toBe(true);
      }
    });

    it('rejects one page step past each bound', () => {
      for (const outside of [field.min - 1, field.max + 1]) {
        expect(
          jobSettingsSchema.safeParse(
            withSetting(field.key, outside * field.scale),
          ).success,
        ).toBe(false);
      }
    });
  },
);

it('shows a saved minute value with separators, or up to two decimals', () => {
  const field = fieldOf('quotaTimeLimitSeconds');
  expect(valueText(pageValue(900, field))).toBe('15');
  expect(valueText(pageValue(1200, field))).toBe('20');
  // 90 seconds and 61 seconds are not whole minutes (design gap 3).
  expect(valueText(pageValue(90, field))).toBe('1.5');
  expect(valueText(pageValue(61, field))).toBe('1.02');
  expect(valueText(pageValue(1000, fieldOf('jobBatchSize')))).toBe('1,000');
  // The input keeps the digits of the same value.
  expect(inputText(pageValue(90, field))).toBe('1.5');
  // A saved value with more than two decimals keeps bounded precision in the input (R7).
  expect(inputText(pageValue(61, field))).toBe('1.02');
  expect(inputText(pageValue(900, field))).toBe('15');
});

it('reads the start hint with the bounds, the default, and the installer source', () => {
  expect(hintText(fieldOf('batchConcurrency'), 4)).toBe(
    '1 to 64 · Default 4, set by the installer',
  );
  expect(hintText(fieldOf('jobBatchSize'), 4)).toBe('1 to 1,000 · Default 500');
  expect(hintText(fieldOf('googleBatchLimit'), 4)).toBe(
    '1 to 250 · Default 250',
  );
  expect(hintText(fieldOf('quotaTimeLimitSeconds'), 4)).toBe(
    '1 to 60 · Default 15',
  );
  expect(hintText(fieldOf('quotaMaxWaitSeconds'), 4)).toBe(
    '1 to 300 · Default 60',
  );
});

it('names the bounds of a field in its error and its end hint', () => {
  expect(rangeErrorText(fieldOf('jobBatchSize'))).toBe('Enter 1 to 1,000.');
  expect(rangeErrorText(fieldOf('googleBatchLimit'))).toBe('Enter 1 to 250.');
  expect(changedText(fieldOf('batchConcurrency'), 4)).toBe(
    'Changed from 4. Applies when you save. Running batches continue.',
  );
  expect(changedText(fieldOf('quotaTimeLimitSeconds'), 15)).toBe(
    'Changed from 15. Applies to batches that start after you save.',
  );
});

it('reads the saved value of an installation without a revision', () => {
  const state = fresh();
  expect(savedStored(state, 'batchConcurrency')).toBeNull();
  expect(appliedStored(state, 'batchConcurrency')).toBe(4);
  expect(savedNumber(state, 'quotaTimeLimitSeconds')).toBe(900);
  expect(appliedStored(state, 'quotaTimeLimitSeconds')).toBe(900);
});

it('reads the saved value of a revision, and the installer value of a saved null', () => {
  const state = fresh({
    revision: 2,
    settings: {
      batchConcurrency: null,
      jobBatchSize: 400,
      googleBatchLimit: 200,
      quotaTimeLimitSeconds: 1200,
      quotaMaxWaitSeconds: 90,
    },
    effective: {
      batchConcurrency: 4,
      jobBatchSize: 400,
      googleBatchLimit: 200,
      quotaTimeLimitSeconds: 1200,
      quotaMaxWaitSeconds: 90,
    },
  });
  expect(savedStored(state, 'batchConcurrency')).toBeNull();
  expect(appliedStored(state, 'batchConcurrency')).toBe(4);
  expect(savedNumber(state, 'jobBatchSize')).toBe(400);
  expect(appliedStored(state, 'quotaMaxWaitSeconds')).toBe(90);
});
