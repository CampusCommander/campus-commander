import * as z from 'zod';
import { deviceSyncFailureSchema } from './devices';

/**
 * The job failure codes of section 1.2: the sync codes, the two revalidation codes, and the three
 * export and import codes of design section 1. A Sheet export adds its two codes (Drive slice
 * design section 6).
 *
 * The module holds the codes alone, so the user contracts and the job contracts both read them
 * without a module cycle.
 */
export const jobFailureSchema = z.union([
  deviceSyncFailureSchema,
  z.enum([
    'permission-changed',
    'connection-changed',
    'storage-unavailable',
    'inventory-unavailable',
    'export-too-large',
    'drive-unavailable',
    'sheet-write-failed',
    // A category job (K16, document B section 7.3).
    'name-in-use',
    'category-changed',
    'not-found',
    // An account action or reset refused a protected account (S4 design section 1).
    'account-protected',
  ]),
]);
export type JobFailure = z.infer<typeof jobFailureSchema>;
