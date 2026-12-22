import {
  JOB_BATCH_INPUT_MAX_BYTES,
  deviceOrgUnitTreeEntrySchema,
  jobFailureSchema,
  userAttributeCategoryObservationSchema,
  type DeviceOrgUnitTreeEntry,
  type UserAttributeCategoryObservation,
} from '@campus/application-contracts';
import {
  CredentialError,
  GoogleConnectionError,
  type CredentialCipher,
  type DelegatedCredential,
  type GoogleUserReader,
} from '@campus/google-connection';
import {
  JobFileExistsError,
  batchResultsPath,
  batchResultsRoundPath,
  type JobFileStore,
} from '@campus/job-files';
import type { EntityCache } from './entity-cache';
import type {
  JobCacheStep,
  JobFollowUp,
  JobFollowUpsContext,
  JobItem,
  JobListStep,
  JobSingleStep,
  JobStepContext,
  JobTypeDefinition,
} from './job-types';
import { JobListFailure } from './job-types';
import { publishUserSchemaChange } from './user-schema-job-types';

/**
 * The OrgUnit sync job type of design 7.2 (`orgUnitSync`, slice 7 card 7c1). The listing calls
 * Google once through the job generation credential and writes files only. `aggregateDataset`
 * compares the listing with the stored tree and writes no cache row. `updateEntityCacheAggregate`
 * calls one SQL function and no Google method (decision E). A changed unit path names one
 * `deviceFullSync` and one `userFullSync` follow-up job.
 */

export interface DirectorySyncDatabase {
  query(
    sql: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface OrgUnitTreeReader {
  readOrgUnitTree(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
  ): Promise<DeviceOrgUnitTreeEntry[]>;
}

export interface DirectorySyncDependencies {
  readonly database: DirectorySyncDatabase;
  readonly cipher: Pick<CredentialCipher, 'open'>;
  readonly reader: OrgUnitTreeReader;
  readonly categories: Pick<GoogleUserReader, 'categories'>;
  readonly cache: Pick<EntityCache, 'increment' | 'publish'>;
}

const listingStep = 'listFromApi';
const aggregateStepName = 'aggregateDataset';
const applyStepName = 'updateEntityCacheAggregate';
const maximumListingFileBytes = JOB_BATCH_INPUT_MAX_BYTES;
/** Round 1 of the applied step belongs to the frame; the apply evidence starts at round 2. */
const firstEvidenceRound = 2;
const lastEvidenceRound = 64;

interface JobCredential {
  readonly generation: number;
  readonly credentialId: string;
  readonly envelope: unknown;
}

interface ListedUnit {
  readonly orgUnitId: string;
  readonly orgUnitPath: string;
  readonly name: string;
  readonly parentOrgUnitId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class DirectorySyncStepInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectorySyncStepInputError';
  }
}

function requireStore(context: JobStepContext): JobFileStore {
  if (!context.store)
    throw new DirectorySyncStepInputError('The job file store is unavailable.');
  return context.store;
}

function failureCodeOf(entry: JobItem): string | undefined {
  const value = Object.values(entry)[0];
  return typeof value?.error === 'string' ? value.error : undefined;
}

function listingPath(jobId: string, executionId: string): string {
  return batchResultsPath(jobId, executionId, listingStep, 0);
}

async function openCredential(
  dependencies: DirectorySyncDependencies,
  context: JobStepContext,
): Promise<DelegatedCredential> {
  let rows: Record<string, unknown>[];
  try {
    rows = (
      await dependencies.database.query(
        'SELECT cc.job_google_credential($1,$2) AS result',
        [context.customerId, context.jobId],
      )
    ).rows;
  } catch (error) {
    const detail = isRecord(error) ? error['detail'] : undefined;
    if (
      detail === 'credential-changed' ||
      detail === 'connection-disconnected' ||
      detail === 'restore-revalidation-required'
    )
      throw new JobListFailure('connection-changed');
    throw error;
  }
  const answer = rows[0]?.['result'];
  if (
    !isRecord(answer) ||
    typeof answer['generation'] !== 'number' ||
    typeof answer['credentialId'] !== 'string'
  )
    throw new Error('The job credential answer is invalid.');
  const credential: JobCredential = {
    generation: answer['generation'],
    credentialId: answer['credentialId'],
    envelope: answer['envelope'],
  };
  try {
    return dependencies.cipher.open(credential.envelope, {
      recordId: credential.credentialId,
      customerId: context.customerId,
      generation: credential.generation,
    });
  } catch (error) {
    if (error instanceof CredentialError)
      throw new JobListFailure('key-unavailable');
    throw error;
  }
}

async function listingStamp(
  dependencies: DirectorySyncDependencies,
): Promise<string> {
  const rows = (
    await dependencies.database.query(
      'SELECT clock_timestamp()::text AS "now"',
      [],
    )
  ).rows;
  const now = rows[0]?.['now'];
  if (typeof now !== 'string' || now.length === 0)
    throw new Error('The database clock answered no read time.');
  return now;
}

/** The Google read of the whole tree (Ruling 2). One call writes one page and no cache row. */
function orgUnitListing(dependencies: DirectorySyncDependencies): JobListStep {
  return {
    async read(context) {
      const credential = await openCredential(dependencies, context);
      // The database clock before the Google call is the stored read time (Ruling 3).
      const observedAt = await listingStamp(dependencies);
      let units: DeviceOrgUnitTreeEntry[];
      try {
        units = await dependencies.reader.readOrgUnitTree(
          credential,
          context.customerId,
          context.signal,
        );
      } catch (error) {
        if (error instanceof GoogleConnectionError)
          throw new JobListFailure(error.code);
        if (error instanceof CredentialError)
          throw new JobListFailure('key-unavailable');
        throw error;
      }
      const parsed = units.map((unit) =>
        deviceOrgUnitTreeEntrySchema.parse(unit),
      );
      return {
        success: parsed.map((unit) => ({
          [unit.orgUnitId]: {
            orgUnitPath: unit.orgUnitPath,
            name: unit.name,
            parentOrgUnitId: unit.parentOrgUnitId,
          },
        })),
        next: null,
        cursor: { observedAt },
      };
    },
    async summary(context) {
      const success: JobItem[] = [];
      for (const page of context.pages) success.push(...page.success);
      return { success, failure: [] };
    },
  };
}

/** Read the complete listing file and the read time that `listFromApi` stamped before Google. */
async function readListing(
  store: JobFileStore,
  jobId: string,
  executionId: string,
): Promise<{ units: ListedUnit[]; observedAt: string }> {
  const path = listingPath(jobId, executionId);
  if (!(await store.exists(path)))
    throw new DirectorySyncStepInputError('The listing wrote no final file.');
  const file = await store.readJson(path, maximumListingFileBytes);
  if (
    !isRecord(file) ||
    !Array.isArray(file['success']) ||
    !Array.isArray(file['failure'])
  )
    throw new DirectorySyncStepInputError('The listing final file is invalid.');
  if (file['failure'].length > 0)
    throw new DirectorySyncStepInputError('The listing ended in a failure.');
  const units: ListedUnit[] = [];
  const seen = new Set<string>();
  for (const entry of file['success']) {
    if (!isRecord(entry) || Object.keys(entry).length !== 1)
      throw new DirectorySyncStepInputError('The listing entry is invalid.');
    const orgUnitId = Object.keys(entry)[0];
    if (orgUnitId === undefined || seen.has(orgUnitId))
      throw new DirectorySyncStepInputError('The listing unit is repeated.');
    const value = entry[orgUnitId];
    if (
      !isRecord(value) ||
      typeof value['orgUnitPath'] !== 'string' ||
      typeof value['name'] !== 'string' ||
      !(
        typeof value['parentOrgUnitId'] === 'string' ||
        value['parentOrgUnitId'] === null
      )
    )
      throw new DirectorySyncStepInputError('The listing unit is invalid.');
    const parsed = deviceOrgUnitTreeEntrySchema.safeParse({
      orgUnitId,
      orgUnitPath: value['orgUnitPath'],
      name: value['name'],
      parentOrgUnitId: value['parentOrgUnitId'],
    });
    if (!parsed.success)
      throw new DirectorySyncStepInputError('The listing unit is invalid.');
    seen.add(orgUnitId);
    units.push(parsed.data);
  }
  if (units.length === 0)
    throw new DirectorySyncStepInputError('The listing holds no unit.');
  const round = await store.readJson(
    batchResultsRoundPath(jobId, executionId, listingStep, 0, 1),
    maximumListingFileBytes,
  );
  const observedAt =
    isRecord(round) && isRecord(round['cursor'])
      ? round['cursor']['observedAt']
      : undefined;
  if (typeof observedAt !== 'string')
    throw new DirectorySyncStepInputError('The listing holds no read time.');
  return { units, observedAt };
}

const cachedUnitsSchema = {
  parse(value: unknown): ListedUnit[] {
    if (!Array.isArray(value))
      throw new DirectorySyncStepInputError('The cached tree is invalid.');
    return value.map((row) => {
      if (
        !isRecord(row) ||
        typeof row['orgUnitId'] !== 'string' ||
        typeof row['orgUnitPath'] !== 'string' ||
        typeof row['name'] !== 'string' ||
        !(
          typeof row['parentOrgUnitId'] === 'string' ||
          row['parentOrgUnitId'] === null
        )
      )
        throw new DirectorySyncStepInputError('The cached tree is invalid.');
      return {
        orgUnitId: row['orgUnitId'],
        orgUnitPath: row['orgUnitPath'],
        name: row['name'],
        parentOrgUnitId: row['parentOrgUnitId'],
      };
    });
  },
};

interface CachedBaseline {
  readonly units: ListedUnit[];
  readonly fingerprint: string;
}

async function cachedBaseline(
  dependencies: DirectorySyncDependencies,
  customerId: string,
): Promise<CachedBaseline> {
  const row = (
    await dependencies.database.query(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'orgUnitId',u.org_unit_id,'orgUnitPath',u.org_unit_path,'name',u.name,
          'parentOrgUnitId',u.parent_org_unit_id) ORDER BY u.org_unit_id),'[]'::jsonb) AS result,
        cc.org_unit_tree_fingerprint($1) AS fingerprint
        FROM cc.org_units u WHERE u.customer_id=$1 AND u.removed_at IS NULL`,
      [customerId],
    )
  ).rows[0];
  const fingerprint = row?.['fingerprint'];
  if (typeof fingerprint !== 'string' || fingerprint.length === 0)
    throw new Error('The cached tree fingerprint is invalid.');
  return {
    units: cachedUnitsSchema.parse(row?.['result']),
    fingerprint,
  };
}

/** The changed fields of one listing against the cached tree (Ruling 2). */
function unitDiff(
  cached: readonly ListedUnit[],
  units: readonly ListedUnit[],
): JobItem[] {
  const cachedById = new Map(cached.map((unit) => [unit.orgUnitId, unit]));
  const listed = new Set(units.map((unit) => unit.orgUnitId));
  const success: JobItem[] = [];
  for (const unit of units) {
    const prior = cachedById.get(unit.orgUnitId);
    if (prior === undefined) {
      success.push({
        [unit.orgUnitId]: {
          orgUnitPath: unit.orgUnitPath,
          name: unit.name,
          parentOrgUnitId: unit.parentOrgUnitId,
        },
      });
      continue;
    }
    const changed: Record<string, unknown> = {};
    if (prior.orgUnitPath !== unit.orgUnitPath)
      changed['orgUnitPath'] = unit.orgUnitPath;
    if (prior.name !== unit.name) changed['name'] = unit.name;
    if (prior.parentOrgUnitId !== unit.parentOrgUnitId)
      changed['parentOrgUnitId'] = unit.parentOrgUnitId;
    if (Object.keys(changed).length > 0)
      success.push({ [unit.orgUnitId]: changed });
  }
  const removed = [...cachedById.keys()].filter((id) => !listed.has(id)).sort();
  for (const id of removed) success.push({ [id]: { removed: true } });
  return success;
}

function evidencePath(
  jobId: string,
  executionId: string,
  round: number,
): string {
  return batchResultsRoundPath(jobId, executionId, applyStepName, 0, round);
}

function evidenceEntries(file: unknown): JobItem[] | null {
  if (!isRecord(file) || !Array.isArray(file['success'])) return null;
  const success: JobItem[] = [];
  for (const entry of file['success']) {
    if (!isRecord(entry) || Object.keys(entry).length !== 1) return null;
    success.push({ ...entry } as JobItem);
  }
  return success;
}

/** Find the durable applied evidence written for one exact cache baseline. */
async function readApplyEvidence(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  fingerprint: string,
): Promise<JobItem[] | null> {
  for (let round = firstEvidenceRound; round <= lastEvidenceRound; round += 1) {
    const path = evidencePath(jobId, executionId, round);
    if (!(await store.exists(path))) return null;
    const file = await store.readJson(path, maximumListingFileBytes);
    if (!isRecord(file) || file['baselineFingerprint'] !== fingerprint)
      continue;
    const entries = evidenceEntries(file);
    if (entries === null)
      throw new DirectorySyncStepInputError('The apply evidence is invalid.');
    return entries;
  }
  return null;
}

/**
 * Write the changed fields against one baseline before the SQL call, so a lost SQL answer keeps
 * the original accepted diff. Rounds are write-once; a retry reuses the file of its baseline
 * (review round 1, R1 and R3).
 */
async function ensureApplyEvidence(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  fingerprint: string,
  observedAt: string,
  success: readonly JobItem[],
): Promise<JobItem[]> {
  const existing = await readApplyEvidence(
    store,
    jobId,
    executionId,
    fingerprint,
  );
  if (existing !== null) return existing;
  for (let round = firstEvidenceRound; round <= lastEvidenceRound; round += 1) {
    const path = evidencePath(jobId, executionId, round);
    if (await store.exists(path)) continue;
    try {
      await store.writeJson(
        path,
        { baselineFingerprint: fingerprint, observedAt, success },
        maximumListingFileBytes,
      );
      return success.map((entry) => ({ ...entry }));
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
    }
  }
  throw new Error('The apply evidence files are full.');
}

/**
 * The tree diff (Ruling 2). It reads the listing file and the cached rows only: no Google call and
 * no cache row write. Added and changed units carry the changed fields only; a removed unit carries
 * `{ "removed": true }`.
 */
function aggregateDataset(
  dependencies: DirectorySyncDependencies,
): JobSingleStep {
  return {
    async run(context) {
      const store = requireStore(context);
      const { units } = await readListing(
        store,
        context.jobId,
        context.executionId,
      );
      const { units: cached } = await cachedBaseline(
        dependencies,
        context.customerId,
      );
      return { success: unitDiff(cached, units), failure: [] };
    },
  };
}

/**
 * The cache write (Ruling 2, decision E). It calls `cc.apply_org_unit_sync` with the complete
 * listing, the exact cache baseline it compared against, and the database read time. The SQL
 * replays its original accepted decision for this job and refuses a changed baseline, so the
 * reported changed fields and `pathChanged` flag describe only the accepted write (review round
 * 1, R1 and R3). The flag stays in the step file metadata for the follow-up hook.
 */
function updateEntityCacheAggregate(
  dependencies: DirectorySyncDependencies,
): JobCacheStep {
  return {
    input: aggregateStepName,
    async apply(_success, context) {
      const store = requireStore(context);
      const { units, observedAt } = await readListing(
        store,
        context.jobId,
        context.executionId,
      );
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const baseline = await cachedBaseline(dependencies, context.customerId);
        const success = await ensureApplyEvidence(
          store,
          context.jobId,
          context.executionId,
          baseline.fingerprint,
          observedAt,
          unitDiff(baseline.units, units),
        );
        let rows: Record<string, unknown>[];
        try {
          rows = (
            await dependencies.database.query(
              'SELECT cc.apply_org_unit_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
              [
                context.customerId,
                context.jobId,
                JSON.stringify(units),
                observedAt,
                baseline.fingerprint,
              ],
            )
          ).rows;
        } catch (error) {
          const detail = isRecord(error) ? error['detail'] : undefined;
          if (
            detail === 'credential-changed' ||
            detail === 'connection-disconnected'
          )
            throw new JobListFailure('connection-changed');
          const code = isRecord(error) ? error['code'] : undefined;
          if (code === '22023') throw new JobListFailure('invalid-response');
          throw error;
        }
        const answer = rows[0]?.['result'];
        if (
          !isRecord(answer) ||
          typeof answer['applied'] !== 'boolean' ||
          typeof answer['pathChanged'] !== 'boolean' ||
          (answer['baselineChanged'] !== undefined &&
            typeof answer['baselineChanged'] !== 'boolean') ||
          (answer['baselineFingerprint'] !== undefined &&
            typeof answer['baselineFingerprint'] !== 'string')
        )
          throw new Error('The OrgUnit apply answer is invalid.');
        if (answer['baselineChanged'] === true) {
          // Another publish changed the tree after our baseline read. Compare again.
          continue;
        }
        if (!answer['applied'])
          return { success: [], failure: [], meta: { pathChanged: false } };
        let applied = success;
        const acceptedBaseline = answer['baselineFingerprint'];
        if (
          typeof acceptedBaseline === 'string' &&
          acceptedBaseline !== baseline.fingerprint
        ) {
          const prior = await readApplyEvidence(
            store,
            context.jobId,
            context.executionId,
            acceptedBaseline,
          );
          if (prior === null)
            throw new Error('The accepted apply evidence is missing.');
          applied = prior;
        }
        return {
          success: applied.map((entry) => ({ ...entry })),
          failure: [],
          meta: { pathChanged: answer['pathChanged'] },
        };
      }
      throw new Error(
        'The OrgUnit cache tree changed while this step applied it.',
      );
    },
  };
}

/** Design 7.2 follow-up: a changed path starts one full device sync and one full user sync. */
async function orgUnitFollowUps(
  context: JobFollowUpsContext,
): Promise<readonly JobFollowUp[]> {
  if (context.status !== 'completed') return [];
  const path = batchResultsPath(
    context.jobId,
    context.executionId,
    applyStepName,
    0,
  );
  if (!(await context.store.exists(path))) return [];
  const file = await context.store.readJson(path, maximumListingFileBytes);
  if (
    !isRecord(file) ||
    !isRecord(file['meta']) ||
    file['meta']['pathChanged'] !== true
  )
    return [];
  return [{ type: 'deviceFullSync' }, { type: 'userFullSync' }];
}

function orgUnitFailureCode(
  status: string,
  failure: readonly JobItem[],
): string | null {
  if (status === 'completed') return null;
  if (status === 'cancelled') return 'interrupted';
  const codes = failure
    .map((entry) => failureCodeOf(entry))
    .filter((code): code is string => code !== undefined);
  return (
    codes.find((code) => jobFailureSchema.safeParse(code).success) ??
    'request-failed'
  );
}

/**
 * The User schema sync job type of design 7.2 (`userSchemaSync`, slice 7 card 7c2). The listing
 * calls Google once through the job generation credential and writes files only.
 * `aggregateDataset` compares the listing with the cached set and writes no cache row.
 * `updateEntityCacheAggregate` calls one SQL function and no Google method (decision E). After a
 * changed set it publishes one schema change.
 */

type ListedCategory = UserAttributeCategoryObservation;

interface CachedCategory {
  readonly schemaId: string;
  readonly schemaName: string;
  readonly displayName: string;
  readonly etag: string | null;
  readonly fields: UserAttributeCategoryObservation['fields'];
}

const cachedCategorySchema = userAttributeCategoryObservationSchema.extend({
  etag: userAttributeCategoryObservationSchema.shape.etag.nullable(),
});

function stableJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** The Google read of the whole category set (Ruling 2). One call writes one page. */
function userSchemaListing(
  dependencies: DirectorySyncDependencies,
): JobListStep {
  return {
    async read(context) {
      // The database clock before the Google call is the stored read time (Ruling 2).
      const observedAt = await listingStamp(dependencies);
      const credential = await openCredential(dependencies, context);
      let categories: UserAttributeCategoryObservation[];
      try {
        categories = await dependencies.categories.categories(
          credential,
          context.customerId,
          context.signal,
        );
      } catch (error) {
        if (error instanceof GoogleConnectionError)
          throw new JobListFailure(error.code);
        if (error instanceof CredentialError)
          throw new JobListFailure('key-unavailable');
        throw error;
      }
      const parsed = categories.map((category) =>
        userAttributeCategoryObservationSchema.parse(category),
      );
      return {
        success: parsed.map((category) => ({
          [category.schemaId]: {
            schemaName: category.schemaName,
            displayName: category.displayName,
            etag: category.etag,
            fields: category.fields,
          },
        })),
        next: null,
        cursor: { observedAt },
      };
    },
    async summary(context) {
      const success: JobItem[] = [];
      for (const page of context.pages) success.push(...page.success);
      const observedAt = context.pages[0]?.cursor?.['observedAt'];
      if (typeof observedAt !== 'string')
        throw new DirectorySyncStepInputError(
          'The listing holds no read time.',
        );
      return { success, failure: [], meta: { observedAt } };
    },
  };
}

/** Read the complete category listing file and the read time stamped before Google. */
async function readCategoryListing(
  store: JobFileStore,
  jobId: string,
  executionId: string,
): Promise<{ categories: ListedCategory[]; observedAt: string }> {
  const path = listingPath(jobId, executionId);
  if (!(await store.exists(path)))
    throw new DirectorySyncStepInputError('The listing wrote no final file.');
  const file = await store.readJson(path, maximumListingFileBytes);
  if (
    !isRecord(file) ||
    !Array.isArray(file['success']) ||
    !Array.isArray(file['failure']) ||
    !isRecord(file['meta']) ||
    typeof file['meta']['observedAt'] !== 'string'
  )
    throw new DirectorySyncStepInputError('The listing final file is invalid.');
  if (file['failure'].length > 0)
    throw new DirectorySyncStepInputError('The listing ended in a failure.');
  const categories: ListedCategory[] = [];
  const seen = new Set<string>();
  for (const entry of file['success']) {
    if (!isRecord(entry) || Object.keys(entry).length !== 1)
      throw new DirectorySyncStepInputError('The listing entry is invalid.');
    const schemaId = Object.keys(entry)[0];
    if (schemaId === undefined || seen.has(schemaId))
      throw new DirectorySyncStepInputError(
        'The listing category is repeated.',
      );
    const value = entry[schemaId];
    if (!isRecord(value))
      throw new DirectorySyncStepInputError('The listing category is invalid.');
    const parsed = userAttributeCategoryObservationSchema.safeParse({
      ...value,
      schemaId,
    });
    if (!parsed.success)
      throw new DirectorySyncStepInputError('The listing category is invalid.');
    seen.add(schemaId);
    categories.push(parsed.data);
  }
  return { categories, observedAt: file['meta']['observedAt'] };
}

async function cachedCategories(
  dependencies: DirectorySyncDependencies,
  customerId: string,
): Promise<{ categories: CachedCategory[]; fingerprint: string }> {
  const row = (
    await dependencies.database.query(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'schemaId',c.schema_id,'schemaName',c.schema_name,'displayName',c.display_name,
          'etag',c.etag,'fields',c.fields) ORDER BY c.schema_id),'[]'::jsonb) AS result,
          cc.user_attribute_category_fingerprint($1) AS fingerprint
        FROM cc.user_attribute_categories c WHERE c.customer_id=$1 AND c.removed_at IS NULL`,
      [customerId],
    )
  ).rows[0];
  const result = row?.['result'];
  if (!Array.isArray(result))
    throw new DirectorySyncStepInputError(
      'The cached category set is invalid.',
    );
  const fingerprint = row?.['fingerprint'];
  if (typeof fingerprint !== 'string' || fingerprint.length === 0)
    throw new DirectorySyncStepInputError(
      'The cached category set is invalid.',
    );
  const categories = result.map((entry) => {
    const parsed = cachedCategorySchema.safeParse(entry);
    if (!parsed.success)
      throw new DirectorySyncStepInputError('The cached category is invalid.');
    return parsed.data;
  });
  return { categories, fingerprint };
}

/** The changed fields of one listing against the cached set (Ruling 2). */
function categoryDiff(
  cached: readonly CachedCategory[],
  categories: readonly ListedCategory[],
): JobItem[] {
  const cachedById = new Map(
    cached.map((category) => [category.schemaId, category]),
  );
  const listed = new Set(categories.map((category) => category.schemaId));
  const success: JobItem[] = [];
  for (const category of categories) {
    const prior = cachedById.get(category.schemaId);
    if (prior === undefined) {
      success.push({
        [category.schemaId]: {
          schemaName: category.schemaName,
          displayName: category.displayName,
          etag: category.etag,
          fields: category.fields,
        },
      });
      continue;
    }
    const changed: Record<string, unknown> = {};
    if (prior.schemaName !== category.schemaName)
      changed['schemaName'] = category.schemaName;
    if (prior.displayName !== category.displayName)
      changed['displayName'] = category.displayName;
    if (prior.etag !== category.etag) changed['etag'] = category.etag;
    if (stableJson(prior.fields) !== stableJson(category.fields))
      changed['fields'] = category.fields;
    if (Object.keys(changed).length > 0)
      success.push({ [category.schemaId]: changed });
  }
  const removed = [...cachedById.keys()]
    .filter((schemaId) => !listed.has(schemaId))
    .sort();
  for (const schemaId of removed)
    success.push({ [schemaId]: { removed: true } });
  return success;
}

/** The category diff (Ruling 2). It reads the listing file and the cached rows only. */
function userSchemaAggregate(
  dependencies: DirectorySyncDependencies,
): JobSingleStep {
  return {
    async run(context) {
      const store = requireStore(context);
      const { categories } = await readCategoryListing(
        store,
        context.jobId,
        context.executionId,
      );
      const { categories: cached } = await cachedCategories(
        dependencies,
        context.customerId,
      );
      return { success: categoryDiff(cached, categories), failure: [] };
    },
  };
}

/**
 * The cache write (Ruling 2, decision E). It calls `cc.apply_user_schema_sync` with the complete
 * listing, the database read time, and the cache baseline fingerprint it compared against. The
 * SQL replays its original accepted decision for this job read and refuses a changed baseline, so
 * the reported changed fields and the schema-change publication describe only the accepted write
 * (review round 1, R1 and R2). An older read or an unchanged set answers no entry. A Redis failure
 * never fails the step (Ruling 4).
 */
function userSchemaCacheApply(
  dependencies: DirectorySyncDependencies,
): JobCacheStep {
  return {
    input: aggregateStepName,
    async apply(_success, context) {
      const store = requireStore(context);
      const { categories, observedAt } = await readCategoryListing(
        store,
        context.jobId,
        context.executionId,
      );
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const baseline = await cachedCategories(
          dependencies,
          context.customerId,
        );
        const success = await ensureApplyEvidence(
          store,
          context.jobId,
          context.executionId,
          baseline.fingerprint,
          observedAt,
          categoryDiff(baseline.categories, categories),
        );
        let rows: Record<string, unknown>[];
        try {
          rows = (
            await dependencies.database.query(
              'SELECT cc.apply_user_schema_sync($1,$2,$3::jsonb,$4::timestamptz,$5) AS result',
              [
                context.customerId,
                context.jobId,
                JSON.stringify(categories),
                observedAt,
                baseline.fingerprint,
              ],
            )
          ).rows;
        } catch (error) {
          const detail = isRecord(error) ? error['detail'] : undefined;
          if (
            detail === 'credential-changed' ||
            detail === 'connection-disconnected'
          )
            throw new JobListFailure('connection-changed');
          const code = isRecord(error) ? error['code'] : undefined;
          if (code === '22023') throw new JobListFailure('invalid-response');
          throw error;
        }
        const answer = rows[0]?.['result'];
        if (
          !isRecord(answer) ||
          typeof answer['applied'] !== 'boolean' ||
          (answer['baselineChanged'] !== undefined &&
            typeof answer['baselineChanged'] !== 'boolean') ||
          (answer['baselineFingerprint'] !== undefined &&
            typeof answer['baselineFingerprint'] !== 'string')
        )
          throw new Error('The user schema apply answer is invalid.');
        if (answer['baselineChanged'] === true) {
          // Another category write changed the set after our baseline read. Compare again.
          continue;
        }
        if (!answer['applied']) return { success: [], failure: [] };
        let applied = success;
        const acceptedBaseline = answer['baselineFingerprint'];
        if (typeof acceptedBaseline !== 'string')
          throw new Error('The user schema apply answer is invalid.');
        if (acceptedBaseline !== baseline.fingerprint) {
          const prior = await readApplyEvidence(
            store,
            context.jobId,
            context.executionId,
            acceptedBaseline,
          );
          if (prior === null)
            throw new Error('The accepted apply evidence is missing.');
          applied = prior;
        }
        if (applied.length > 0)
          await publishUserSchemaChange(dependencies.cache, context.customerId);
        return {
          success: applied.map((entry) => ({ ...entry })),
          failure: [],
        };
      }
      throw new Error(
        'The user schema cache set changed while this step applied it.',
      );
    },
  };
}

/**
 * The `orgUnitSync` and `userSchemaSync` definitions (Ruling 1 and 2). The 7c1 tree type keeps its
 * answers. Card 7c2 adds the user schema type.
 */
export function createDirectorySyncJobTypes(
  dependencies: DirectorySyncDependencies,
): readonly JobTypeDefinition[] {
  return [
    {
      type: 'orgUnitSync',
      dataKey: 'orgUnits',
      itemActions: null,
      steps: [],
      head: ['listFromApi'],
      tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
      resultStep: 'updateEntityCacheAggregate',
      appliedStep: 'updateEntityCacheAggregate',
      handlers: {
        listFromApi: orgUnitListing(dependencies),
        aggregateDataset: aggregateDataset(dependencies),
        updateEntityCacheAggregate: updateEntityCacheAggregate(dependencies),
      },
      failureCode: orgUnitFailureCode,
      followUps: orgUnitFollowUps,
    },
    {
      type: 'userSchemaSync',
      dataKey: 'categories',
      itemActions: null,
      steps: [],
      head: ['listFromApi'],
      tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
      resultStep: 'updateEntityCacheAggregate',
      appliedStep: 'updateEntityCacheAggregate',
      handlers: {
        listFromApi: userSchemaListing(dependencies),
        aggregateDataset: userSchemaAggregate(dependencies),
        updateEntityCacheAggregate: userSchemaCacheApply(dependencies),
      },
      failureCode: orgUnitFailureCode,
    },
  ];
}
