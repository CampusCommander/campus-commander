import {
  USER_BY_IDS_LIMIT,
  userRowSchema,
  userStreamEventSchema,
  type UserRow,
  type UserStreamEvent,
} from '@campus/application-contracts';
import { z } from 'zod';
import type { EntityDescriptor } from '../entity-kit/entity-descriptor';

/** The browser descriptor of the user entity (design section 4). */
export const userDescriptor: EntityDescriptor<UserRow, UserStreamEvent> = {
  type: 'user',
  route: '/api/users',
  rowId: 'userId',
  byIdsField: 'userIds',
  byIdsLimit: USER_BY_IDS_LIMIT,
  rowsSchema: z.array(userRowSchema),
  streamEventSchema: userStreamEventSchema,
  events: ['entity-batch', 'job-finished', 'full-sync', 'schema-change'],
  bannerTitle: 'Directory observation is stale',
  nouns: { one: 'user', many: 'users' },
  refreshButton: 'Refresh Users',
  rowVersion: (row) => row.recordVersion,
};
