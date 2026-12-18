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
  DEFAULT_CUSTOMER_TIME_ZONE,
  customerTimeZoneReceiptSchema,
  customerTimeZoneSchema,
  customerTimeZoneStateSchema,
  customerTimeZoneWriteSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';

/** The read also accepts an absent zone, so the default of Ruling 13 has one home. */
const readStateSchema = customerTimeZoneStateSchema
  .extend({ timeZone: customerTimeZoneSchema.nullable() })
  .nullable();

/**
 * The customer time zone setting of design 12 Q5 and the eng-lead ruling of 2026-12-13. The
 * setting has its own revision chain and its own route, because `customerSettingsSchema` is a
 * strict object: a new key would break the client parse and a client save would drop it.
 *
 * `cc.read_customer_time_zone` answers `America/New_York` with `isDefault` true while the install
 * holds no saved row. `cc.save_customer_time_zone` admits a platform administrator only, and it
 * repeats the request ID, expected revision, receipt, and security event rules of
 * `cc.save_customer_settings`.
 */
@Injectable()
export class CustomerTimeZoneService {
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
          throw new ForbiddenException({ error: 'forbidden' });
        if (parsed.data.code === '22023' || parsed.data.code === '23514')
          throw new BadRequestException({ error: 'invalid-time-zone' });
        if (
          parsed.data.code === 'P0001' &&
          ['revision-conflict', 'request-conflict'].includes(
            parsed.data.detail ?? '',
          )
        ) {
          throw new ConflictException({ error: parsed.data.detail });
        }
      }
      throw new ServiceUnavailableException({
        error: 'time-zone-store-unavailable',
      });
    }
  }

  /** The effective zone and its revision. `null` before a customer is confirmed. */
  async read(session: SessionResponse) {
    const result = await this.query(
      'SELECT cc.read_customer_time_zone($1,$2) AS result',
      this.actor(session),
    );
    const parsed = readStateSchema.parse(result);
    if (parsed === null) return null;
    const timeZone = parsed.timeZone ?? DEFAULT_CUSTOMER_TIME_ZONE;
    return customerTimeZoneStateSchema.parse({
      ...parsed,
      timeZone,
      isDefault: parsed.timeZone === null ? true : parsed.isDefault,
    });
  }

  async save(
    session: SessionResponse,
    input: z.infer<typeof customerTimeZoneWriteSchema>,
    correlation: string,
  ) {
    return customerTimeZoneReceiptSchema.parse(
      await this.query(
        'SELECT cc.save_customer_time_zone($1,$2,$3,$4,$5,$6,$7) AS result',
        [
          ...this.actor(session),
          input.customerId,
          input.expectedRevision,
          input.requestId,
          input.timeZone,
          correlation,
        ],
      ),
    );
  }
}
