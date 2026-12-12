import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { Jobs, type JobsOptions } from './jobs';

@Injectable()
export class JobsService extends Jobs {
  constructor(database: DatabaseService, options: JobsOptions = {}) {
    super(database, options);
  }
}
