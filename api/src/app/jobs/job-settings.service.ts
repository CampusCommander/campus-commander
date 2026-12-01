import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  jobSettingsReceiptSchema,
  jobSettingsStateSchema,
  jobSettingsWriteSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';

/**
 * The job settings read, save, and receipt of addendum section 2.4 (card B8). The SQL functions
 * check the actor again, so the controller authorization is the first of two checks.
 */
@Injectable()
export class JobSettingsService {
  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: DatabaseService,
  ) {}

  private actor(session: SessionResponse) {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async query(sql: string, values: unknown[]) {
    try {
      return (await this.database.connection.query(sql, values)).rows[0]?.[
        'result'
      ];
    } catch (error) {
      const parsed = z
        .object({ code: z.string(), detail: z.string().optional() })
        .safeParse(error);
      if (parsed.success) {
        if (parsed.data.code === '42501')
          throw new ForbiddenException({ reason: 'forbidden' });
        if (parsed.data.code === '22023')
          throw new BadRequestException({ reason: 'invalid-settings' });
        if (
          parsed.data.code === 'P0001' &&
          ['revision-conflict', 'request-conflict'].includes(
            parsed.data.detail ?? '',
          )
        ) {
          throw new ConflictException({ reason: parsed.data.detail });
        }
      }
      throw new ServiceUnavailableException({
        reason: 'job-settings-store-unavailable',
      });
    }
  }

  async read(session: SessionResponse) {
    return jobSettingsStateSchema
      .nullable()
      .parse(
        await this.query('SELECT cc.read_job_settings($1,$2,$3) AS result', [
          ...this.actor(session),
          this.configuration.jobBatchConcurrency,
        ]),
      );
  }

  async save(
    session: SessionResponse,
    input: z.infer<typeof jobSettingsWriteSchema>,
    correlation: string,
  ) {
    return jobSettingsReceiptSchema.parse(
      await this.query(
        'SELECT cc.save_job_settings($1,$2,$3,$4,$5,$6,$7) AS result',
        [
          ...this.actor(session),
          input.customerId,
          input.expectedRevision,
          input.requestId,
          JSON.stringify(input.settings),
          correlation,
        ],
      ),
    );
  }

  async receipt(session: SessionResponse, requestId: string) {
    const result = await this.query(
      'SELECT cc.read_job_settings_receipt($1,$2,$3) AS result',
      [...this.actor(session), requestId],
    );
    if (!result) throw new NotFoundException({ reason: 'receipt-not-found' });
    return jobSettingsReceiptSchema.parse(result);
  }
}
