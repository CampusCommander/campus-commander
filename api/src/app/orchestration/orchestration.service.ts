import { Injectable } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { ConfigurationService } from '../configuration/configuration.service';
import {
  serviceRequest,
  ServiceResponseError,
  ServiceTimeoutError,
} from '../configuration/service-http';
import { protectSecretValue } from '../error-log';
import type { ScheduleJobWorkflow } from '../jobs/job-schedule-flow';
import { OrchestrationStartError } from './orchestration-start-error';

export { OrchestrationStartError };

/** The flow-level pool of `deployment/kestra/job-execution-batch.yaml`. */
const batchPool = /^(concurrency:\n {2}limit: )\d+$/m;

/** The eight Kestra states that end an execution (`State.Type.isTerminated` of 1.3.37). */
const ENDED_STATES = new Set([
  'SUCCESS',
  'WARNING',
  'FAILED',
  'KILLED',
  'CANCELLED',
  'RETRIED',
  'SKIPPED',
  'RESUBMITTED',
]);

/** The nine Kestra states of a flow that has not ended (`State.Type` of 1.3.37). */
const LIVING_STATES = [
  'CREATED',
  'SUBMITTED',
  'RUNNING',
  'PAUSED',
  'RESTARTED',
  'KILLING',
  'QUEUED',
  'RETRYING',
  'BREAKPOINT',
];

/** The read limit of one job execution: a job with 100 batches exceeds 64 KB. */
const EXECUTION_READ_LIMIT = 8 * 1024 * 1024;

/** The per-job batch limit of `deployment/kestra/job-execution.yaml` and `-poll.yaml`. */
const jobBatchLimit = /^( {4}concurrencyLimit: )\d+$/m;
const jobBatchBlock =
  /(- id: (?:batches|issue)\n(?: {4}.*\n)*? {4}concurrencyLimit: )\d+$/m;

/** The system code of one failed request, or undefined. */
function systemCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** True when one failed execution request proves that no execution started. */
function definiteExecuteRefusal(error: unknown): boolean {
  // A 4xx answer is a refusal. A 5xx answer is uncertain: Kestra may have started the run.
  if (error instanceof ServiceResponseError)
    return error.status >= 400 && error.status < 500;
  // A closed connection refused the request before Kestra read it.
  return ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(
    systemCode(error) ?? '',
  );
}

/**
 * Write the effective "Parallel batches" setting into one of the two job flows (design section 12
 * Q6, eng-lead ruling 5). Kestra 1.3.37 accepts a fixed integer in both fields, so the API
 * substitutes the number at each upload. A flow without either field stops the start.
 */
export function withJobConcurrency(flow: string, limit: number): string {
  const pattern = batchPool.test(flow)
    ? batchPool
    : jobBatchBlock.test(flow)
      ? jobBatchBlock
      : jobBatchLimit;
  if (!pattern.test(flow))
    throw new Error('The flow holds no batch concurrency field.');
  return flow.replace(pattern, `$1${limit}`);
}

@Injectable()
export class OrchestrationService {
  constructor(private readonly configuration: ConfigurationService) {}

  private async request(
    path: string,
    method?: string,
    body?: string,
    contentType?: string,
    sizeLimit?: number,
  ) {
    const service = this.configuration.deployment?.services.kestra;
    if (!service) throw new Error('Orchestration is not configured.');
    const raw = this.configuration
      .secret(service.authSecretRef)
      .toString('utf8');
    protectSecretValue(raw);
    const credentials = z
      .strictObject({
        username: z.string().min(1),
        password: z.string().min(1),
      })
      .parse(JSON.parse(raw));
    const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
    protectSecretValue(authorization);
    return serviceRequest(
      this.configuration,
      service,
      path,
      authorization,
      method,
      body,
      contentType,
      sizeLimit,
    );
  }

  async healthy() {
    await this.request('/api/v1/main/flows/search?size=1');
    return true;
  }

  /** One flow ID of the schedule flow table rule (migration 040 `cc.job_schedules`). */
  private static flowId(id: string): string {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(id))
      throw new Error('The flow ID is invalid.');
    return id;
  }

  /**
   * Create one schedule flow. Kestra creates a flow from a POST of the whole document; a change
   * deletes the old flow and posts the new one (Ruling 4). The document is JSON, which is YAML,
   * and travels as application/x-yaml.
   */
  async putScheduleFlow(id: string, document: string) {
    const flowId = OrchestrationService.flowId(id);
    if (typeof document !== 'string' || document.length === 0)
      throw new Error('The flow document is required.');
    await this.request(
      '/api/v1/main/flows',
      'POST',
      document,
      'application/x-yaml',
    );
    return flowId;
  }

  /** Delete one schedule flow. A 404 counts as deleted (Ruling 4). */
  async deleteScheduleFlow(id: string) {
    const flowId = OrchestrationService.flowId(id);
    try {
      await this.request(
        `/api/v1/main/flows/campus.application/${flowId}`,
        'DELETE',
      );
    } catch (error) {
      if (!(error instanceof ServiceResponseError) || error.status !== 404)
        throw error;
    }
  }

  /**
   * Answer true only when Kestra serves the exact source of this write's uploaded flow. Every
   * upload carries one operation ID, so a match proves ownership of this upload; a newer
   * successful operation always serves a different source (review round 2 R3).
   */
  async scheduleFlowMatches(id: string, document: string) {
    const flowId = OrchestrationService.flowId(id);
    if (typeof document !== 'string' || document.length === 0)
      throw new Error('The flow document is required.');
    let source: string;
    try {
      const answer = await this.request(
        `/api/v1/main/flows/campus.application/${flowId}?source=true`,
      );
      source = z
        .object({ source: z.string() })
        .parse(JSON.parse(answer)).source;
    } catch (error) {
      if (error instanceof ServiceResponseError && error.status === 404)
        return false;
      throw error;
    }
    return source === document;
  }

  /** Upload the detail cache expiry flow of design section 6.7 and the 2026-12-17 ruling. */
  async deployDetailExpiryFlow() {
    await this.deployFlow('job-detail-expiry.yaml', 'job_detail_expiry');
  }

  /**
   * Upload the batch flow and the registered job flow with the effective "Parallel batches"
   * setting. The workflow is `job_execution` or `job_execution_poll`; any other value refuses
   * before any upload.
   */
  async deployJobFlows(
    batchConcurrency: number,
    workflow: ScheduleJobWorkflow,
  ) {
    const limit = z.number().int().min(1).max(64).parse(batchConcurrency);
    const jobFlow = z
      .enum(['job_execution', 'job_execution_poll'])
      .parse(workflow);
    await this.deployFlow(
      'job-execution-batch.yaml',
      'job_execution_batch',
      limit,
    );
    if (jobFlow === 'job_execution_poll')
      await this.deployFlow(
        'job-execution-poll.yaml',
        'job_execution_poll',
        limit,
      );
    else await this.deployFlow('job-execution.yaml', 'job_execution', limit);
  }

  /**
   * Create or update one repository flow before each execution. The batch-mode flows take the
   * effective "Parallel batches" setting, because Kestra 1.3.37 accepts a fixed integer in each
   * concurrency field, so the API substitutes the number at each upload (design section 12 Q6 and
   * eng-lead ruling 5).
   */
  private async deployFlow(
    file: string,
    id: string,
    batchConcurrency?: number,
  ) {
    const source = await readFile(
      resolve(process.cwd(), 'deployment/kestra', file),
      'utf8',
    );
    const flow =
      batchConcurrency === undefined
        ? source
        : withJobConcurrency(source, batchConcurrency);
    const flowPath = `/api/v1/main/flows/campus.application/${id}`;
    let exists = true;
    try {
      await this.request(flowPath);
    } catch (error) {
      if (error instanceof ServiceResponseError && error.status === 404)
        exists = false;
      else throw error;
    }
    await this.request(
      exists ? flowPath : '/api/v1/main/flows',
      exists ? 'PUT' : 'POST',
      flow,
      'application/x-yaml',
    );
  }

  /** Start one execution. Inputs are validated identifiers without line breaks. */
  private async execute(id: string, inputs: Record<string, string>) {
    const boundary = `cc-${randomUUID()}`;
    const body =
      Object.entries(inputs)
        .map(
          ([name, value]) =>
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        )
        .join('') + `--${boundary}--\r\n`;
    return z
      .object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) })
      .parse(
        JSON.parse(
          await this.request(
            `/api/v1/main/executions/campus.application/${id}`,
            'POST',
            body,
            `multipart/form-data; boundary=${boundary}`,
          ),
        ),
      ).id;
  }

  /**
   * Start one execution of one job (design 6.2 and 6.4, slice 5 scope item 4). The batch flow
   * deploys first, so the job flow always finds its subflow. Both flows take the effective
   * "Parallel batches" setting in their concurrency fields.
   *
   * Card 6b adds the second job flow: a type with a poll step runs `job_execution_poll`. The
   * workflow ID is one of the two names, and every other value refuses before any flow deploys
   * (guard G13).
   */
  async startJobExecution(input: {
    customerId: string;
    jobId: string;
    correlationId: string;
    batchConcurrency: number;
    workflow: 'job_execution' | 'job_execution_poll';
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        correlationId: z.uuid(),
        // The settings bound of `cc.job_settings_valid` (migration 035).
        batchConcurrency: z.number().int().min(1).max(64),
        workflow: z.enum(['job_execution', 'job_execution_poll']),
      })
      .parse(input);
    try {
      await this.deployFlow(
        'job-execution-batch.yaml',
        'job_execution_batch',
        values.batchConcurrency,
      );
      if (values.workflow === 'job_execution_poll')
        await this.deployFlow(
          'job-execution-poll.yaml',
          'job_execution_poll',
          values.batchConcurrency,
        );
      else
        await this.deployFlow(
          'job-execution.yaml',
          'job_execution',
          values.batchConcurrency,
        );
    } catch (error) {
      // Neither flow deployed, so the execution was never requested.
      throw new OrchestrationStartError(true, { cause: error });
    }
    try {
      return await this.execute(values.workflow, {
        customerId: values.customerId,
        jobId: values.jobId,
        correlationId: values.correlationId,
      });
    } catch (error) {
      throw new OrchestrationStartError(definiteExecuteRefusal(error), {
        cause: error,
      });
    }
  }

  /**
   * Start the small end flow for a job whose Kestra execution ended while its worker died
   * (eng-lead ruling R41 (c)). It deploys the flow and starts it with the four IDs of the
   * database claim. It never uses a Kestra restart or replay: that would run a failed batch
   * again and send to Google again.
   */
  async startJobFinalize(ids: {
    customerId: string;
    jobId: string;
    correlationId: string;
    executionId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        correlationId: z.uuid(),
        executionId: z.uuid(),
      })
      .parse(ids);
    await this.deployFlow('job-finalize.yaml', 'job_finalize');
    return await this.execute('job_finalize', {
      customerId: values.customerId,
      jobId: values.jobId,
      correlationId: values.correlationId,
      executionId: values.executionId,
    });
  }

  /**
   * Answer true only when the Kestra execution ended and no batch flow of it lives. The eight
   * ended states of Kestra 1.3.37 are `State.Type.isTerminated`; every other word is living or
   * unknown and answers false. A 404 replaces only the state rule: it counts as ended only for an
   * old row and only when Kestra answers healthy after the 404, because a wrong address answers
   * 404 for each job. Both an ended state and a qualified 404 need the same search for a living
   * batch flow, with the original parent ID, the nine living states, and `size=1`; only a numeric
   * `total` of 0 answers true. Every other fault throws or answers false, so it ends nothing.
   */
  async jobFlowEnded(
    kestraExecutionId: string,
    old: boolean,
  ): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kestraExecutionId))
      throw new Error('The Kestra execution ID is invalid.');
    if (typeof old !== 'boolean')
      throw new Error('The age of the row is required.');
    let ended: boolean;
    try {
      const answer = await this.request(
        `/api/v1/main/executions/${kestraExecutionId}`,
        undefined,
        undefined,
        undefined,
        EXECUTION_READ_LIMIT,
      );
      const state = z
        .object({ state: z.object({ current: z.string() }) })
        .parse(JSON.parse(answer)).state.current;
      ended = ENDED_STATES.has(state);
    } catch (error) {
      if (!(error instanceof ServiceResponseError) || error.status !== 404)
        throw error;
      if (!old) return false;
      try {
        await this.healthy();
      } catch {
        return false;
      }
      ended = true;
    }
    if (!ended) return false;
    // A batch flow outlives its failed parent. The search counts a living child of this
    // execution, and it ignores an ended child and the children of another job. It runs after
    // an ended state and after a qualified 404: a 404 replaces only the state rule.
    const query = new URLSearchParams();
    query.set('triggerExecutionId', kestraExecutionId);
    for (const living of LIVING_STATES) query.append('state', living);
    query.set('size', '1');
    const page = z
      .object({ total: z.number().int() })
      .parse(
        JSON.parse(
          await this.request(`/api/v1/main/executions/search?${query}`),
        ),
      );
    return page.total === 0;
  }

  async check(correlationId: string) {
    await this.deployFlow('phase2-connection.yaml', 'phase2_connection');
    const marker = 'campus-commander-phase-2';
    const execution = {
      id: await this.execute('phase2_connection', { correlationId, marker }),
    };
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const result = z
        .object({
          state: z.object({ current: z.string() }),
          taskRunList: z
            .array(
              z.object({ taskId: z.string(), outputs: z.unknown().optional() }),
            )
            .optional(),
        })
        .parse(
          JSON.parse(
            await this.request(`/api/v1/main/executions/${execution.id}`),
          ),
        );
      if (result.state.current === 'SUCCESS') {
        const outputs = z
          .object({ body: z.string() })
          .parse(
            result.taskRunList?.find((task) => task.taskId === 'dispatch')
              ?.outputs,
          );
        const response = z
          .object({
            status: z.literal('completed'),
            correlationId: z.literal(correlationId),
            executionId: z.literal(execution.id),
            markerSha256: z.string(),
          })
          .parse(JSON.parse(outputs.body));
        const expected = createHash('sha256')
          .update(
            JSON.stringify({
              correlationId,
              executionId: execution.id,
              marker,
            }),
          )
          .digest('hex');
        if (response.markerSha256 !== expected)
          throw new Error('The worker result failed verification.');
        return;
      }
      if (
        ['FAILED', 'KILLED', 'CANCELLED', 'WARNING'].includes(
          result.state.current,
        )
      )
        throw new Error('The synthetic task failed.');
      await setTimeout(500);
    }
    throw new ServiceTimeoutError();
  }
}
