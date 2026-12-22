import type { JobStepName } from '@campus/job-files';
import type {
  JobBatchSingleStep,
  JobCacheStep,
  JobExternalStep,
  JobItem,
  JobItemValue,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobTypeDefinition,
} from './job-types';

/**
 * The test job type of the step endpoint frame (slice 4 item 15). It calls no Google API and no
 * production source imports it: only the frame tests register it, under the `deviceUpdate` key
 * (slice 4 ruling 6). Each item is `{ "<id>": { "value": "<text>" } }`; an item that carries a
 * `fail` code becomes a failure with that `error`.
 */

/** The type key of the fixture. The 040 type CHECK holds no test value. */
export const ECHO_TYPE = 'deviceUpdate';

/** The workflow of the fixture job row. */
export const ECHO_WORKFLOW = 'test-echo';

/** The data key of the fixture. */
export const ECHO_DATA_KEY = 'items';

export interface EchoSpy {
  /** Every entity ID sent to one round, in order. */
  readonly sent: string[];
  /** Every entity ID that the cache step applied, in order. */
  readonly applied: string[];
  /** The number of `sendRound` calls. */
  roundCalls: number;
  /**
   * A hook that runs after one round answers and before its round file is written. A test lands
   * a cancel request here to exercise the cancel between rounds.
   */
  afterRound?: (round: number, ids: readonly string[]) => Promise<void> | void;
}

/** One made-up item of the fixture. */
export function echoItem(
  index: number,
  over: { value?: string; fail?: string } = {},
): JobItem {
  const id = `echo-${String(index).padStart(4, '0')}`;
  const value = over.value ?? `value-${index}`;
  const entry: JobItemValue =
    over.fail === undefined ? { value } : { value, fail: over.fail };
  return { [id]: entry };
}

/** A jobConfig of the fixture. The frame compares it with the job row. */
export function echoJobConfig(input: {
  jobId: string;
  customerId: string;
  batchSize: number;
  roundSize: number;
  items: readonly JobItem[];
  correlationId: string;
}): Record<string, unknown> {
  return {
    type: ECHO_TYPE,
    createdBy: 'echo-fixture',
    createdOn: new Date().toISOString(),
    options: { roundSize: input.roundSize },
    data: { [ECHO_DATA_KEY]: input.items },
    jobId: input.jobId,
    customerId: input.customerId,
    batchSize: input.batchSize,
    correlationId: input.correlationId,
  };
}

/** One single step of the fixture: what `run` answers, and the received context. */
export interface EchoSingle {
  /** The answer of `run`. A formula receives the context and the job files. */
  answer(
    context: JobStepContext,
    files: JobStepFiles,
  ): Promise<JobStepArrays> | JobStepArrays;
}

/** The single steps of the fixture type (slice 9a scope item 1). */
export interface EchoSingles {
  readonly before?: readonly JobStepName[];
  readonly after?: readonly JobStepName[];
  readonly afterFor?: (
    options: Readonly<Record<string, unknown>>,
  ) => readonly JobStepName[];
  readonly singles: Readonly<Partial<Record<JobStepName, EchoSingle>>>;
}

/** The fixture registry entry. A test creates one per run and passes it to the frame. */
export function createEchoJobType(
  spy: EchoSpy,
  single?: EchoSingles,
): JobTypeDefinition {
  const external: JobExternalStep = {
    rounds(items, options) {
      const requested = options['roundSize'];
      const size =
        typeof requested === 'number' &&
        Number.isInteger(requested) &&
        requested > 0
          ? requested
          : Math.max(items.length, 1);
      const groups: JobItem[][] = [];
      for (let start = 0; start < items.length; start += size)
        groups.push(items.slice(start, start + size));
      return groups;
    },
    async sendRound(group) {
      spy.roundCalls += 1;
      const round = spy.roundCalls;
      const success: JobItem[] = [];
      const failure: JobItem[] = [];
      const ids: string[] = [];
      for (const item of group) {
        const id = entityId(item);
        ids.push(id);
        spy.sent.push(id);
        const value = item[id] ?? {};
        const fail = value['fail'];
        // A Google refusal, a not-found item, and a quota answer are failure entries, not a
        // thrown error (Kestra spike 2026-12-11, card requirement 1).
        if (typeof fail === 'string') failure.push({ [id]: { error: fail } });
        else success.push({ [id]: { value: value['value'] } });
      }
      if (spy.afterRound) await spy.afterRound(round, ids);
      return { success, failure } satisfies JobStepArrays;
    },
  };
  const cache: JobCacheStep = {
    input: 'updateApiData',
    async apply(success) {
      const applied: JobItem[] = [];
      for (const item of success) {
        const id = entityId(item);
        spy.applied.push(id);
        applied.push({ [id]: { cached: true } });
      }
      return { success: applied, failure: [] } satisfies JobStepArrays;
    },
  };
  const singleHandlers: Partial<Record<JobStepName, JobBatchSingleStep>> = {};
  for (const [name, singleStep] of Object.entries(single?.singles ?? {}))
    singleHandlers[name as JobStepName] = {
      async run(context, files) {
        return await singleStep.answer(context, files);
      },
    };
  return {
    type: ECHO_TYPE,
    dataKey: ECHO_DATA_KEY,
    itemActions: null,
    steps: ['updateApiData', 'updateEntityCache'],
    before: single?.before,
    after: single?.after,
    afterFor: single?.afterFor,
    resultStep: 'updateApiData',
    handlers: {
      updateApiData: external,
      updateEntityCache: cache,
      ...singleHandlers,
    },
  };
}

function entityId(item: JobItem): string {
  const [id] = Object.keys(item);
  if (id === undefined) throw new Error('The echo item holds no entity ID.');
  return id;
}
