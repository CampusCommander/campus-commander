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

  /** Create or update one repository flow before each execution. */
  private async deployFlow(file: string, id: string) {
    const flow = await readFile(
      resolve(process.cwd(), 'deployment/kestra', file),
      'utf8',
    );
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

  async startDeviceSync(input: {
    customerId: string;
    syncId: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        syncId: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('device-sync.yaml', 'device_sync');
    return this.execute('device_sync', values);
  }

  /** Start one full user sync (design card K7). Card K8 builds the route that calls it. */
  async startUserSync(input: {
    customerId: string;
    syncId: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        syncId: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('user-sync.yaml', 'user_sync');
    return this.execute('user_sync', values);
  }

  async startEntitySync(input: {
    customerId: string;
    jobId: string;
    batchCount: number;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        batchCount: z.number().int().min(1).max(1000),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('entity-sync.yaml', 'entity_sync');
    return this.execute('entity_sync', {
      customerId: values.customerId,
      jobId: values.jobId,
      batches: JSON.stringify(
        Array.from({ length: values.batchCount }, (_, index) => index),
      ),
      correlationId: values.correlationId,
    });
  }

  async startDeviceUpdate(input: {
    customerId: string;
    jobId: string;
    dispatchToken: string;
    batchCount: number;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        dispatchToken: z.uuid(),
        // The design permits 100,000 devices and batch sizes 1 to 250, so one
        // write job can hold 100,000 batches (design section 5.2).
        batchCount: z.number().int().min(1).max(100_000),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('device-update.yaml', 'device_update');
    return this.execute('device_update', {
      customerId: values.customerId,
      jobId: values.jobId,
      dispatchToken: values.dispatchToken,
      batches: JSON.stringify(
        Array.from({ length: values.batchCount }, (_, index) => index),
      ),
      correlationId: values.correlationId,
    });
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
   * Start one export job. The flow claims the job with this lease and ends it with `interrupted`
   * from its `errors` block when the run is lost (design section 5).
   */
  async startDeviceExport(input: {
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
    await this.deployFlow('device-export.yaml', 'device_export');
    return this.execute('device_export', {
      customerId: values.customerId,
      jobId: values.jobId,
      leaseId: values.leaseId,
      correlationId: values.correlationId,
    });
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
    batch?: number;
    verifyAttempt?: string;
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
        batch: z.number().int().min(0).max(99_999).optional(),
        verifyAttempt: z.uuid().optional(),
        correlationId: z.uuid(),
      })
      .refine(
        (value) =>
          // A batch reconcile claims one attempt for `all` or for one operation. The old
          // reconcile names one attempt for one operation and none for `all`.
          value.batch !== undefined
            ? value.verifyAttempt !== undefined
            : value.operationNumber === 'all'
              ? value.verifyAttempt === undefined
              : value.verifyAttempt !== undefined,
        { message: 'A read-back attempt accompanies one operation number.' },
      )
      .parse(input);
    await this.deployFlow(
      'device-update-reconcile.yaml',
      'device_update_reconcile',
    );
    return this.execute('device_update_reconcile', {
      customerId: values.customerId,
      jobId: values.jobId,
      operationNumber: String(values.operationNumber),
      ...(values.verifyAttempt ? { verifyAttempt: values.verifyAttempt } : {}),
      ...(values.batch === undefined ? {} : { batch: String(values.batch) }),
      correlationId: values.correlationId,
    });
  }

  /** Start the poll run of one awaiting-devices command job (design section 4 step 5). */
  async startDeviceCommandPoll(input: {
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
    await this.deployFlow('device-command-poll.yaml', 'device_command_poll');
    return this.execute('device_command_poll', {
      customerId: values.customerId,
      jobId: values.jobId,
      leaseId: values.leaseId,
      correlationId: values.correlationId,
    });
  }

  /** Start the poll run of one awaiting-devices job batch (addendum section 6.6 step 4). */
  async startJobBatchPoll(input: {
    customerId: string;
    jobId: string;
    batch: number;
    leaseId: string;
    correlationId: string;
  }): Promise<string> {
    const values = z
      .strictObject({
        customerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        jobId: z.uuid(),
        /** The batch number runs from 0. The batch count is bounded by the planner. */
        batch: z.number().int().min(0).max(99_999),
        /** The poll attempt that the due call set. */
        leaseId: z.uuid(),
        correlationId: z.uuid(),
      })
      .parse(input);
    await this.deployFlow('device-command-poll.yaml', 'device_command_poll');
    return this.execute('device_command_poll', {
      customerId: values.customerId,
      jobId: values.jobId,
      batch: String(values.batch),
      leaseId: values.leaseId,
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
