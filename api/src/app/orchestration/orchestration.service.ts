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
import { OrchestrationStartError } from './orchestration-start-error';

export { OrchestrationStartError };

/** The flow-level pool of `deployment/kestra/job-execution-batch.yaml`. */
const batchPool = /^(concurrency:\n {2}limit: )\d+$/m;

/** The per-job batch limit of `deployment/kestra/job-execution.yaml`. */
const jobBatchLimit = /^( {4}concurrencyLimit: )\d+$/m;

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
  const pattern = batchPool.test(flow) ? batchPool : jobBatchLimit;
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

  /** Upload both generic job flows with the effective "Parallel batches" setting. */
  async deployJobFlows(batchConcurrency: number) {
    const limit = z.number().int().min(1).max(64).parse(batchConcurrency);
    await this.deployFlow(
      'job-execution-batch.yaml',
      'job_execution_batch',
      limit,
    );
    await this.deployFlow('job-execution.yaml', 'job_execution', limit);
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
   * Start one job batch. The flow carries identities and file references only (addendum section 5,
   * rule J8). The dispatcher counts the batch slots, so the flow sets no concurrency limit.
   */
  async startJobBatch(input: {
    customerId: string;
    jobId: string;
    kind: string;
    batch: number;
    attemptId: string;
    inputArtifactId: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        kind: z.string().regex(/^[a-z][a-z-]{0,63}$/),
        // The batch number runs from 0. The batch count is bounded by the planner.
        batch: z.number().int().min(0).max(99_999),
        attemptId: z.uuid(),
        inputArtifactId: z.string().min(1).max(256),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('job-batch.yaml', 'job_batch');
    return this.execute('job_batch', {
      customerId: values.customerId,
      jobId: values.jobId,
      kind: values.kind,
      batch: String(values.batch),
      attemptId: values.attemptId,
      inputArtifactId: values.inputArtifactId,
      correlationId: values.correlationId,
    });
  }

  /**
   * Start one execution of one job (design 6.2 and 6.4, slice 5 scope item 4). The batch flow
   * deploys first, so the job flow always finds its subflow. Both flows take the effective
   * "Parallel batches" setting in their concurrency fields.
   *
   * Card 6b adds the second job flow: a type whose steps end in a poll loop runs
   * `job_execution_poll`. The workflow ID is one of the two names, and every other value refuses
   * before any flow deploys (guard G13).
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
   * Start one validation job. The flow claims the job with this lease and ends it with
   * `interrupted` from its `errors` block when the run is lost (design section 6).
   */
  async startDeviceImport(input: {
    customerId: string;
    jobId: string;
    leaseId: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        leaseId: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('device-import.yaml', 'device_import');
    return this.execute('device_import', {
      customerId: values.customerId,
      jobId: values.jobId,
      leaseId: values.leaseId,
      correlationId: values.correlationId,
    });
  }

  async startDeviceUpdateReconcile(input: {
    customerId: string;
    jobId: string;
    operationNumber: number | 'all';
    /** The batch of a fan-out reconcile (addendum section 10.4). */
    batch: number;
    verifyAttempt: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        operationNumber: z.union([
          z.literal('all'),
          z.number().int().min(1).max(2147483647),
        ]),
        /** The batch number runs from 0. The batch count is bounded by the planner. */
        batch: z.number().int().min(0).max(99_999),
        verifyAttempt: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow(
      'device-update-reconcile.yaml',
      'device_update_reconcile',
    );
    return this.execute('device_update_reconcile', {
      customerId: values.customerId,
      jobId: values.jobId,
      operationNumber: String(values.operationNumber),
      verifyAttempt: values.verifyAttempt,
      batch: String(values.batch),
      correlationId: values.correlationId,
    });
  }

  /** Start the one call of an admitted category job (design card K16, B section 7.1). */
  async startUserSchemaChange(input: {
    customerId: string;
    jobId: string;
    dispatchToken: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        dispatchToken: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('user-schema-change.yaml', 'user_schema_change');
    return this.execute('user_schema_change', values);
  }

  /** Start the one run of an admitted value job (design card K24, B section 7.2). */
  async startUserAttributeUpdate(input: {
    customerId: string;
    jobId: string;
    dispatchToken: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        dispatchToken: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow(
      'user-attribute-update.yaml',
      'user_attribute_update',
    );
    return this.execute('user_attribute_update', values);
  }

  /** Start one read-back of an Unknown value operation (B section 7.3). */
  async startUserAttributeReconcile(input: {
    customerId: string;
    jobId: string;
    operationNumber: number;
    verifyAttempt?: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        operationNumber: z.number().int().min(1),
        verifyAttempt: z.uuid().optional(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow(
      'user-attribute-update-reconcile.yaml',
      'user_attribute_update_reconcile',
    );
    return this.execute('user_attribute_update_reconcile', {
      customerId: values.customerId,
      jobId: values.jobId,
      operationNumber: String(values.operationNumber),
      ...(values.verifyAttempt === undefined
        ? {}
        : { verifyAttempt: values.verifyAttempt }),
      correlationId: values.correlationId,
    });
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
