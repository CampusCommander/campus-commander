import * as z from 'zod';
import { googleCustomerIdSchema } from './google-connection';
import { deviceSyncFailureSchema } from './devices';
import { googleHealthFailureSchema } from './google-health';
import { jobFailureSchema } from './job-failures';
import { jobDisplayIdSchema } from './job-identifiers';

const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const userId = z.string().min(1).max(128);
const orgUnitPath = z.string().min(1).max(4096).startsWith('/');
const filterText = z.string().trim().min(1).max(256);
/** A Google schema name or field name: letters, digits, `_`, and `-` (B section 5). */
const attributeNameSource = '[A-Za-z0-9_-]{1,200}';
const attributeName = new RegExp(`^${attributeNameSource}$`);
const attributeText = z.string().regex(attributeName);
const displayName = z.string().min(1).max(200);
const recordVersion = z.number().int().min(1);
/** A Google `schemaId` or `fieldId`. It stays an opaque string, whatever characters it holds (C8). */
const googleSchemaId = z.string().min(1).max(200);
const etag = z.string().min(1).max(200);
/** The digest form of the device previews. A category plan freezes the same way (B section 6). */
const manifestDigest = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * C1: the one ID of one attribute. The grid uses it as its column ID, the filter panel as the key
 * of its chip and predicate, and the draft store as the key of its draft (design section 1).
 * The form is `attr:<schemaName>.<fieldName>`, after the Google query form (B section 12, E13).
 */
export function userAttributeKey(
  schemaName: string,
  fieldName: string,
): string {
  if (!attributeName.test(schemaName) || !attributeName.test(fieldName))
    throw new Error('An attribute name holds letters, digits, _ and - only.');
  return `attr:${schemaName}.${fieldName}`;
}

/** The C1 ID of one attribute, as the client and the API read it. */
export const userAttributeKeySchema = z
  .string()
  .regex(new RegExp(`^attr:${attributeNameSource}\\.${attributeNameSource}$`));
export type UserAttributeKey = z.infer<typeof userAttributeKeySchema>;

/**
 * A JSON dictionary that keeps every own key, including `__proto__`.
 * Zod's record drops an own `__proto__` key, so this schema validates each value
 * and rebuilds the object with own data properties. The object prototype stays
 * unchanged.
 */
export function jsonDictionarySchema<V extends z.ZodType>(
  valueSchema: V,
): z.ZodType<Record<string, z.output<V>>, unknown> {
  return z.unknown().transform((input, ctx) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      ctx.addIssue({ code: 'custom', message: 'Expected a JSON object.' });
      return z.NEVER;
    }
    const output: Record<string, z.output<V>> = {};
    for (const key of Object.keys(input)) {
      const parsed = valueSchema.safeParse(
        (input as Record<string, unknown>)[key],
      );
      if (!parsed.success) {
        for (const issue of parsed.error.issues)
          ctx.addIssue({
            code: 'custom',
            message: issue.message,
            path: [key, ...issue.path],
          });
        continue;
      }
      Object.defineProperty(output, key, {
        value: parsed.data,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  });
}

/** The raw `customSchemas` object of one user, stored and served unchanged (A section 5.1). */
export const userCustomSchemasSchema = jsonDictionarySchema(
  jsonDictionarySchema(z.json()),
);
export type UserCustomSchemas = z.infer<typeof userCustomSchemasSchema>;

const recordShape = {
  userId,
  primaryEmail: z.email().max(254),
  orgUnitPath,
  givenName: z.string().max(256).nullable(),
  familyName: z.string().max(256).nullable(),
  fullName: z.string().max(4096).nullable(),
  suspended: z.boolean(),
  suspensionReason: z.string().max(4096).nullable(),
  archived: z.boolean(),
  lastLoginTime: timestamp.nullable(),
  creationTime: timestamp.nullable(),
  twoStepEnrolled: z.boolean(),
  isAdmin: z.boolean(),
  isDelegatedAdmin: z.boolean(),
  department: z.string().max(4096).nullable(),
  title: z.string().max(4096).nullable(),
  aliases: z.array(z.email().max(254)).max(1000),
  customSchemas: userCustomSchemasSchema,
};

/** One user as the Google reader returns it. The cache adds `lastEntitySync`. */
export const userObservationSchema = z.strictObject(recordShape);
export type UserObservation = z.infer<typeof userObservationSchema>;

/** One user as Redis stores it. Readers add `stale` at read time. */
export const userRecordSchema = z.strictObject({
  ...recordShape,
  /** When Campus Commander last read this user from Google. */
  lastEntitySync: timestamp,
});
export type UserRecord = z.infer<typeof userRecordSchema>;

/** One grid row: the record, its freshness, and the version that a write reports (A section 8). */
export const userRowSchema = z.strictObject({
  ...recordShape,
  lastEntitySync: timestamp,
  stale: z.boolean(),
  recordVersion,
});
export type UserRow = z.infer<typeof userRowSchema>;

/** One user as the details page reads it. A removed user keeps its row and names its removal. */
export const userDetailSchema = z.strictObject({
  ...recordShape,
  lastEntitySync: timestamp,
  stale: z.boolean(),
  removedAt: timestamp.nullable(),
  recordVersion,
});
export type UserDetail = z.infer<typeof userDetailSchema>;

/** The status of one user: Archived over Suspended over Active (A section 15.4). */
export const userStatusSchema = z.enum(['active', 'suspended', 'archived']);
export type UserStatus = z.infer<typeof userStatusSchema>;
export const userTwoStepSchema = z.enum(['enrolled', 'not-enrolled']);
export type UserTwoStep = z.infer<typeof userTwoStepSchema>;
/** Ruling 4: a super admin reads `super`, a delegated admin reads `delegated`, and any other user reads `none`. */
export const userAdminRoleSchema = z.enum(['super', 'delegated', 'none']);
export type UserAdminRole = z.infer<typeof userAdminRoleSchema>;
export const userSortFieldSchema = z.enum([
  'fullName',
  'primaryEmail',
  'orgUnitPath',
  'status',
  'lastLoginTime',
  'creationTime',
  'department',
  'title',
]);
export type UserSortField = z.infer<typeof userSortFieldSchema>;

/** Each attribute operator follows one info type (baseline default 4). */
export const userAttributeOperatorSchema = z.enum([
  'contains',
  'numberRange',
  'dateRange',
  'is',
  'hasValue',
]);
export type UserAttributeOperator = z.infer<typeof userAttributeOperatorSchema>;

const attributeShape = {
  field: z.literal('attribute'),
  schemaName: attributeText,
  fieldName: attributeText,
};

/** One attribute predicate. It names the category, the attribute, and its value (A section 8). */
export const userAttributePredicateSchema = z.union([
  z.strictObject({
    ...attributeShape,
    operator: z.literal('contains'),
    value: filterText,
  }),
  z
    .strictObject({
      ...attributeShape,
      operator: z.literal('numberRange'),
      from: z.number(),
      to: z.number(),
    })
    .refine((range) => range.from <= range.to, {
      message: 'A number range starts at or below its end.',
    }),
  z
    .strictObject({
      ...attributeShape,
      operator: z.literal('dateRange'),
      from: z.iso.date(),
      to: z.iso.date(),
    })
    .refine((range) => range.from <= range.to, {
      message: 'A date range starts at or below its end.',
    }),
  z.strictObject({
    ...attributeShape,
    operator: z.literal('is'),
    value: z.boolean(),
  }),
  z.strictObject({ ...attributeShape, operator: z.literal('hasValue') }),
]);
export type UserAttributePredicate = z.infer<
  typeof userAttributePredicateSchema
>;

const textField = z.enum(['fullName', 'primaryEmail', 'department', 'title']);
const textOperator = z.enum(['contains', 'startsWith', 'equals']);

/** Each field type offers only its own operators, and chips combine with AND (A section 8). */
export const userPredicateSchema = z.union([
  z.strictObject({
    field: textField,
    operator: textOperator,
    value: filterText,
  }),
  z.strictObject({ field: textField, operator: z.literal('isEmpty') }),
  z.strictObject({
    field: z.literal('aliases'),
    operator: z.enum(['contains', 'equals']),
    value: filterText,
  }),
  z.strictObject({
    field: z.literal('aliases'),
    operator: z.literal('isEmpty'),
  }),
  z.strictObject({
    field: z.literal('orgUnitPath'),
    operator: z.literal('in'),
    values: z.array(orgUnitPath).max(1000),
  }),
  z.strictObject({
    field: z.literal('status'),
    operator: z.literal('is'),
    values: z.array(userStatusSchema).max(3),
  }),
  z.strictObject({
    field: z.literal('twoStep'),
    operator: z.literal('is'),
    values: z.array(userTwoStepSchema).max(2),
  }),
  z.strictObject({
    field: z.literal('adminRole'),
    operator: z.literal('is'),
    values: z.array(userAdminRoleSchema).max(3),
  }),
  z.strictObject({
    field: z.literal('lastLoginTime'),
    operator: z.enum(['before', 'after']),
    value: timestamp,
  }),
  z.strictObject({
    field: z.literal('creationTime'),
    operator: z.enum(['before', 'after']),
    value: timestamp,
  }),
  userAttributePredicateSchema,
]);
export type UserPredicate = z.infer<typeof userPredicateSchema>;

/** One browser tab's selection in the Users grid. The API scopes it to the signed-in person. */
export const userSelectionKeySchema = z.strictObject({
  gridId: z.literal('users'),
  tabId: z.uuid(),
});
export type UserSelectionKey = z.infer<typeof userSelectionKeySchema>;

/** IDs per by-ids request. A grid holds at most 1,000 rows, so the client sends two requests. */
export const USER_BY_IDS_LIMIT = 500;
const selectionIds = z.array(userId).min(1).max(2000);

export const userSelectionOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('selectAll'),
    predicates: z.array(userPredicateSchema).max(20),
  }),
  z.strictObject({ op: z.literal('deselectAll') }),
  z.strictObject({ op: z.literal('select'), ids: selectionIds }),
  z.strictObject({ op: z.literal('deselect'), ids: selectionIds }),
]);
export type UserSelectionOp = z.infer<typeof userSelectionOpSchema>;

export const userSelectionChangeSchema = z.strictObject({
  gridId: z.literal('users'),
  tabId: z.uuid(),
  ops: z.array(userSelectionOpSchema).min(1).max(100),
});
export type UserSelectionChange = z.infer<typeof userSelectionChangeSchema>;

export const userSelectionResolveSchema = z.strictObject({
  gridId: z.literal('users'),
  tabId: z.uuid(),
  rowIds: z.array(userId).max(2000),
  /** The grid's filters, for a group row that the row IDs cannot answer. */
  predicates: z.array(userPredicateSchema).max(20).default([]),
});

/** What Select All captured and the API's count. User IDs stay on the server. */
export const userSelectionSpecSchema = z.strictObject({
  terms: z
    .array(
      z.strictObject({
        type: z.literal('all'),
        predicates: z.array(userPredicateSchema).max(20),
      }),
    )
    .max(50),
  added: count,
  excluded: count,
  selectedCount: count,
  /** The expiry time of a selection that lapsed, or null while the selection is current. */
  expiredAt: timestamp.nullable(),
});
export type UserSelectionSpec = z.infer<typeof userSelectionSpecSchema>;

/** The answer of Refresh Selected. `selected` counts the users the job reads. */
export const userSelectionRefreshSchema = z.strictObject({
  jobId: z.uuid().nullable(),
  selected: z.number().int().min(1).max(100_000),
});
export type UserSelectionRefresh = z.infer<typeof userSelectionRefreshSchema>;

export const userQuerySchema = z.strictObject({
  predicates: z.array(userPredicateSchema).max(20).default([]),
  sort: z
    .strictObject({
      field: userSortFieldSchema,
      direction: z.enum(['asc', 'desc']),
    })
    .default({ field: 'fullName', direction: 'asc' }),
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(1000).default(100),
  /** Show All Selected limits the query to this tab's selection. */
  selection: userSelectionKeySchema.nullable().default(null),
});
export type UserQuery = z.output<typeof userQuerySchema>;

export const userPageSchema = z.strictObject({
  rows: z.array(userRowSchema).max(1000),
  matching: count,
  total: count,
  observedAt: timestamp.nullable(),
  /** The refresh job this page started for its stale users, when one started. */
  refreshJobId: z.uuid().nullable(),
});
export type UserPage = z.infer<typeof userPageSchema>;

export const userByIdsSchema = z.strictObject({
  userIds: z.array(userId).min(1).max(USER_BY_IDS_LIMIT),
});

/** The stale count of one result set and whether a refresh job runs for the customer (A section 8). */
export const userFreshnessSchema = z.strictObject({
  stale: count,
  refreshing: z.boolean(),
});
export type UserFreshness = z.infer<typeof userFreshnessSchema>;

/** The state of the user inventory. It copies the device state without the telemetry part. */
export const userSyncStateSchema = z.strictObject({
  customerId: googleCustomerIdSchema,
  generation: z.number().int().positive(),
  status: z.enum(['never', 'running', 'ready', 'failed']),
  observedAt: timestamp.nullable(),
  userCount: count,
  failure: deviceSyncFailureSchema.nullable(),
  startedAt: timestamp.nullable(),
  checkedAt: timestamp.nullable(),
  stale: z.boolean(),
});
export type UserSyncState = z.infer<typeof userSyncStateSchema>;

/**
 * The users feed events of document A section 8. The feed drops the job ID, the batch counters,
 * the job record, the requester, and every failure that the caller cannot see, as the device feed
 * does. Every event names the entity type `user` (A section 15.4).
 */
export const userStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('entity-batch'),
    entityType: z.literal('user'),
    ids: z.array(userId).max(1000),
    removedIds: z.array(userId).max(1000),
  }),
  z.strictObject({
    type: z.literal('job-finished'),
    entityType: z.literal('user'),
    failure: deviceSyncFailureSchema.nullable(),
  }),
  z.strictObject({
    type: z.literal('full-sync'),
    entityType: z.literal('user'),
    sync: userSyncStateSchema,
  }),
  // The schema list changed after a category job, so the category tab reads it again (B section 9).
  z.strictObject({
    type: z.literal('schema-change'),
    entityType: z.literal('user'),
  }),
]);
export type UserStreamEvent = z.infer<typeof userStreamEventSchema>;

/** The answer of Refresh Domain. The sync and the domain read report separately. */
const userDomainRefreshShape = z.strictObject({
  sync: userSyncStateSchema,
  domain: z.strictObject({
    status: z.enum(['refreshed', 'failed']),
    /** A passed check carries no reason. A failed check names its cause. */
    reason: z
      .union([googleHealthFailureSchema, z.enum(['busy', 'unavailable'])])
      .nullable(),
  }),
});
export const userDomainRefreshSchema = userDomainRefreshShape.refine(
  (answer: z.infer<typeof userDomainRefreshShape>) =>
    (answer.domain.reason === null) === (answer.domain.status === 'refreshed'),
  {
    message: 'A refreshed check carries no reason. A failed check names one.',
  },
);
export type UserDomainRefresh = z.infer<typeof userDomainRefreshSchema>;

export const userOrgUnitSchema = z.strictObject({
  path: orgUnitPath,
  users: count,
});
export type UserOrgUnit = z.infer<typeof userOrgUnitSchema>;
export const userOrgUnitsSchema = z.array(userOrgUnitSchema).max(10000);

/** The Google account holds at most 100 categories and 100 attributes (B section 5). */
export const USER_ATTRIBUTE_CATEGORY_LIMIT = 100;
export const USER_ATTRIBUTE_FIELD_LIMIT = 100;

/** The seven info types of an attribute (B section 8.1). */
export const userAttributeFieldTypeSchema = z.enum([
  'STRING',
  'INT64',
  'DOUBLE',
  'BOOL',
  'DATE',
  'EMAIL',
  'PHONE',
]);
export type UserAttributeFieldType = z.infer<
  typeof userAttributeFieldTypeSchema
>;
/** `readAccessType`: "Admins and the user" or "Everyone in the organization" (B section 3). */
export const userAttributeVisibilitySchema = z.enum([
  'ADMINS_AND_SELF',
  'ALL_DOMAIN_USERS',
]);
export type UserAttributeVisibility = z.infer<
  typeof userAttributeVisibilitySchema
>;

/** The optional range of a number attribute. Google treats it as indicative (B section 3). */
export const userAttributeRangeSchema = z.strictObject({
  minValue: z.number().nullable(),
  maxValue: z.number().nullable(),
});
export type UserAttributeRange = z.infer<typeof userAttributeRangeSchema>;

/** One attribute of the cache: the Google metadata and the users that hold a value (B section 5). */
export const userAttributeFieldSchema = z.strictObject({
  fieldId: googleSchemaId,
  fieldName: attributeText,
  displayName,
  fieldType: userAttributeFieldTypeSchema,
  multiValued: z.boolean(),
  indexed: z.boolean(),
  readAccessType: userAttributeVisibilitySchema,
  numericIndexingSpec: userAttributeRangeSchema.nullable(),
  holders: count,
});
export type UserAttributeField = z.infer<typeof userAttributeFieldSchema>;

/** One category of the cache: its Google metadata, its attributes, and its holders (B section 9). */
export const userAttributeCategorySchema = z.strictObject({
  schemaId: googleSchemaId,
  schemaName: attributeText,
  displayName,
  etag,
  fields: z
    .array(userAttributeFieldSchema)
    .min(1)
    .max(USER_ATTRIBUTE_FIELD_LIMIT),
  holders: count,
  /** When Campus Commander last read the categories from Google. */
  readAt: timestamp.nullable(),
});
export type UserAttributeCategory = z.infer<typeof userAttributeCategorySchema>;

/** One attribute as the Google reader returns it. The cache adds the holder count. */
export const userAttributeFieldObservationSchema =
  userAttributeFieldSchema.omit({
    holders: true,
  });
export type UserAttributeFieldObservation = z.infer<
  typeof userAttributeFieldObservationSchema
>;

/**
 * One category as the Google reader returns it. The cache adds the holder counts
 * and the read time (B section 9). The `schemaId` stays an opaque string (C8).
 */
export const userAttributeCategoryObservationSchema =
  userAttributeCategorySchema
    .extend({
      fields: z
        .array(userAttributeFieldObservationSchema)
        .min(1)
        .max(USER_ATTRIBUTE_FIELD_LIMIT),
    })
    .omit({ holders: true, readAt: true });
export type UserAttributeCategoryObservation = z.infer<
  typeof userAttributeCategoryObservationSchema
>;

/** The two limit counts of the account, with the maximum of each (B section 5). */
export const userAttributeLimitsSchema = z.strictObject({
  categories: count,
  categoryLimit: z.number().int().positive(),
  attributes: count,
  attributeLimit: z.number().int().positive(),
});
export type UserAttributeLimits = z.infer<typeof userAttributeLimitsSchema>;

/** The category read of B section 10 row 1: the categories, the limit counts, and the cache time. */
export const userAttributeCategoriesSchema = z.strictObject({
  categories: z
    .array(userAttributeCategorySchema)
    .max(USER_ATTRIBUTE_CATEGORY_LIMIT),
  limits: userAttributeLimitsSchema,
  observedAt: timestamp.nullable(),
});
export type UserAttributeCategories = z.infer<
  typeof userAttributeCategoriesSchema
>;

/** The three category changes of the editor (B section 6.1). A plan kind is also its job action. */
export const userAttributeCategoryPlanKindSchema = z.enum([
  'create-category',
  'edit-category',
  'delete-category',
]);
export type UserAttributeCategoryPlanKind = z.infer<
  typeof userAttributeCategoryPlanKindSchema
>;

/** The one Google call of each plan kind. One save gives one plan and one call (B section 6.1). */
export const USER_ATTRIBUTE_CATEGORY_PLAN_METHODS: Readonly<
  Record<UserAttributeCategoryPlanKind, 'insert' | 'update' | 'delete'>
> = {
  'create-category': 'insert',
  'edit-category': 'update',
  'delete-category': 'delete',
};

/** The properties that an edit changes on a kept attribute (B section 5). A name and an info type
 * are locked, so they never appear here. */
export const userAttributeCategoryPlanPropertySchema = z.enum([
  'displayName',
  'multiValued',
  'indexed',
  'readAccessType',
  'numericIndexingSpec',
]);
export type UserAttributeCategoryPlanProperty = z.infer<
  typeof userAttributeCategoryPlanPropertySchema
>;

/**
 * One attribute of a category draft (B sections 5 and 6.1). A kept attribute carries its cached
 * field ID, and a new attribute carries null. An edit copies every property of a kept field from
 * the schema cache, the number range included (C3).
 */
export const userAttributeCategoryDraftFieldSchema = z
  .strictObject({
    fieldId: googleSchemaId.nullable(),
    fieldName: attributeText,
    displayName,
    fieldType: userAttributeFieldTypeSchema,
    multiValued: z.boolean(),
    indexed: z.boolean(),
    readAccessType: userAttributeVisibilitySchema,
    /** The optional range of a whole-number or a decimal attribute (K19, B section 5). */
    numericIndexingSpec: userAttributeRangeSchema.nullable(),
  })
  .refine(
    (field) =>
      field.numericIndexingSpec === null ||
      field.fieldType === 'INT64' ||
      field.fieldType === 'DOUBLE',
    { message: 'A number range belongs to a number attribute.' },
  );
export type UserAttributeCategoryDraftField = z.infer<
  typeof userAttributeCategoryDraftFieldSchema
>;

/** A create draft: the new category name and its attributes. Google assigns every field ID. */
export const userAttributeCategoryCreateDraftSchema = z
  .strictObject({
    schemaName: attributeText,
    displayName,
    fields: z
      .array(userAttributeCategoryDraftFieldSchema)
      .min(1)
      .max(USER_ATTRIBUTE_FIELD_LIMIT),
  })
  .refine((draft) => draft.fields.every((field) => field.fieldId === null), {
    message: 'A new attribute carries no field ID.',
  });
export type UserAttributeCategoryCreateDraft = z.infer<
  typeof userAttributeCategoryCreateDraftSchema
>;

/** An edit draft: the category label and every attribute that the save keeps or adds. A cached
 * schema name never changes (B section 5). */
export const userAttributeCategoryEditDraftSchema = z.strictObject({
  displayName,
  fields: z
    .array(userAttributeCategoryDraftFieldSchema)
    .min(1)
    .max(USER_ATTRIBUTE_FIELD_LIMIT),
});
export type UserAttributeCategoryEditDraft = z.infer<
  typeof userAttributeCategoryEditDraftSchema
>;

/**
 * The plan request of B section 10: `{ kind, schemaId?, baseEtag?, draft }`. A create names a new
 * category. An edit and a delete name the cached category and the `etag` that the plan compares.
 * The `schemaId` stays an opaque string (C8).
 */
export const userAttributeCategoryPlanRequestSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('create-category'),
      draft: userAttributeCategoryCreateDraftSchema,
    }),
    z.strictObject({
      kind: z.literal('edit-category'),
      schemaId: googleSchemaId,
      baseEtag: etag,
      draft: userAttributeCategoryEditDraftSchema,
    }),
    z.strictObject({
      kind: z.literal('delete-category'),
      schemaId: googleSchemaId,
      baseEtag: etag,
    }),
  ],
);
export type UserAttributeCategoryPlanRequest = z.infer<
  typeof userAttributeCategoryPlanRequestSchema
>;

/** One attribute change of a plan (B section 6.1). A removed attribute carries its holder count,
 * and a changed one names the properties that move. */
export const userAttributeCategoryPlanChangeSchema = z
  .strictObject({
    change: z.enum(['added', 'changed', 'removed']),
    fieldId: googleSchemaId.nullable(),
    fieldName: attributeText,
    displayName,
    properties: z.array(userAttributeCategoryPlanPropertySchema).max(5),
    holders: count.nullable(),
  })
  .refine(
    (change) => (change.fieldId === null) === (change.change === 'added'),
    {
      message: 'An added attribute has no ID, and another change names one.',
    },
  )
  .refine(
    (change) => change.change === 'changed' || change.properties.length === 0,
    {
      message: 'Only a changed attribute names a property.',
    },
  )
  .refine(
    (change) => change.change !== 'changed' || change.properties.length > 0,
    {
      message: 'A changed attribute names at least one property.',
    },
  )
  .refine(
    (change) => change.change !== 'removed' || change.properties.length === 0,
    {
      message: 'A removed attribute names no property.',
    },
  )
  .refine(
    (change) => (change.holders !== null) === (change.change === 'removed'),
    { message: 'A removed attribute carries its holder count.' },
  )
  .refine(
    (change) => new Set(change.properties).size === change.properties.length,
    { message: 'A property occurs once.' },
  );
export type UserAttributeCategoryPlanChange = z.infer<
  typeof userAttributeCategoryPlanChangeSchema
>;

/**
 * The plan answer of B section 10: the Google method, each change, the phrase to type, the two
 * limit counts after the save, the expiry, and the digest.
 */
export const userAttributeCategoryPlanSchema = z
  .strictObject({
    planId: z.uuid(),
    kind: userAttributeCategoryPlanKindSchema,
    method: z.enum(['insert', 'update', 'delete']),
    /** The cached category. A create carries null, because Google assigns the ID. */
    schemaId: googleSchemaId.nullable(),
    schemaName: attributeText,
    /** The category label that the plan writes, or the cached label on a delete. */
    displayName,
    /** The cached `etag` that the plan compares before it writes. A create carries none. */
    baseEtag: etag.nullable(),
    /** A save removes and adds attributes, so a plan holds up to twice the field limit. */
    changes: z
      .array(userAttributeCategoryPlanChangeSchema)
      .max(USER_ATTRIBUTE_FIELD_LIMIT * 2),
    /** The phrase that the person types: an attribute name or the category display name. */
    phrase: z.string().min(1).max(200).nullable(),
    /** The two limit counts after the save (B section 5). */
    limits: userAttributeLimitsSchema,
    preparedAt: timestamp,
    expiresAt: timestamp,
    digest: manifestDigest,
  })
  .refine(
    (plan) => plan.method === USER_ATTRIBUTE_CATEGORY_PLAN_METHODS[plan.kind],
    {
      message: 'The Google method follows the plan kind.',
    },
  )
  .refine((plan) => Date.parse(plan.expiresAt) > Date.parse(plan.preparedAt), {
    message: 'A plan expires after it was prepared.',
  })
  .refine(
    (plan) => (plan.schemaId === null) === (plan.kind === 'create-category'),
    { message: 'A create plan names no cached category.' },
  )
  .refine(
    (plan) => (plan.baseEtag === null) === (plan.kind === 'create-category'),
    { message: 'A create plan carries no cached etag.' },
  )
  .refine(
    (plan) =>
      plan.kind !== 'create-category' ||
      plan.changes.every((change) => change.change === 'added'),
    { message: 'A create plan adds attributes.' },
  )
  .refine(
    (plan) =>
      plan.kind !== 'delete-category' ||
      plan.changes.every((change) => change.change === 'removed'),
    { message: 'A delete plan removes attributes.' },
  )
  // An edit can change only the category label, so its change list stays empty (B section 6.1).
  .refine(
    (plan) => plan.kind !== 'create-category' || plan.changes.length > 0,
    {
      message: 'A create plan adds one attribute.',
    },
  )
  .refine(
    (plan) =>
      (plan.phrase !== null) ===
      (plan.kind === 'delete-category' ||
        plan.changes.some((change) => change.change === 'removed')),
    { message: 'A removal and a delete require the typed phrase.' },
  );
export type UserAttributeCategoryPlan = z.infer<
  typeof userAttributeCategoryPlanSchema
>;

/** The confirm body of B section 10: `{ digest, acknowledged, typedPhrase? }`. The caller trims
 * the phrase. */
export const userAttributeCategoryPlanConfirmRequestSchema = z.strictObject({
  digest: manifestDigest,
  acknowledged: z.literal(true),
  typedPhrase: z.string().min(1).max(200).optional(),
});
export type UserAttributeCategoryPlanConfirmRequest = z.infer<
  typeof userAttributeCategoryPlanConfirmRequestSchema
>;

/** The receipt of a category plan confirm. It names the `CAT-` job and its change count. */
export const userAttributeCategoryJobReceiptSchema = z
  .strictObject({
    jobId: z.uuid(),
    displayId: jobDisplayIdSchema,
    status: z.literal('accepted'),
    action: userAttributeCategoryPlanKindSchema,
    changeCount: count,
  })
  .refine((receipt) => receipt.displayId.startsWith('CAT-'), {
    message: 'A category job carries a CAT display ID.',
  });
export type UserAttributeCategoryJobReceipt = z.infer<
  typeof userAttributeCategoryJobReceiptSchema
>;

/** Google's text size rule: 500 characters for a single value (B section 8.1, E10). */
export const USER_ATTRIBUTE_TEXT_MAX = 500;
/** Google's largest list: 150 values (B section 3). A list also takes 50 values of 500 characters,
 * so no single total text bound applies; each entry keeps the 500-character rule. */
export const USER_ATTRIBUTE_VALUES_LIMIT = 150;
/** The edit-list bound of E17: 2,500 edits on at most 500 users. The user bound is
 * `USER_BY_IDS_LIMIT`, because a grid holds the same 500 users per request. */
export const USER_ATTRIBUTE_EDITS_LIMIT = 2500;

/** One text value: 1 to 500 code points and a visible character (B section 8.1, E10). The value
 * keeps its spaces, because a text entry never trims. */
const attributeTextValue = z
  .string()
  .refine((value) => value.length <= 2 * USER_ATTRIBUTE_TEXT_MAX, {
    message: 'An attribute text holds 1 to 500 characters.',
  })
  .refine(
    (value) => {
      const length = [...value].length;
      return length >= 1 && length <= USER_ATTRIBUTE_TEXT_MAX;
    },
    { message: 'An attribute text holds 1 to 500 characters.' },
  )
  .refine((value) => value.trim().length > 0, {
    message: 'An attribute text needs a visible character.',
  });

/** One value that a person enters: text, a whole or a decimal number, or a yes or no answer
 * (B section 8.1). The route refuses a whole number outside the JSON safe range (E10), because
 * only the category cache names the info type of the attribute. */
export const userAttributeValueSchema = z.union([
  attributeTextValue,
  z.number().finite(),
  z.boolean(),
]);
export type UserAttributeValue = z.infer<typeof userAttributeValueSchema>;

/** The entered values of one change, in order. Google's largest list holds 150 entries. */
export const userAttributeValuesSchema = z
  .array(userAttributeValueSchema)
  .max(USER_ATTRIBUTE_VALUES_LIMIT);
export type UserAttributeValues = z.infer<typeof userAttributeValuesSchema>;

/** The value of one user and attribute as the preview rows and the edits read it: one value, or a
 * list of values for a multi-value attribute. A missing value is null at the field, and an empty
 * list is no value, so a row list holds at least one entry. */
export const userAttributeRowValueSchema = z.union([
  userAttributeValueSchema,
  userAttributeValuesSchema.min(1),
]);
export type UserAttributeRowValue = z.infer<typeof userAttributeRowValueSchema>;

/** The five value modes of B section 8.3. Clear names both Clear value and Clear values, because
 * both send a `null` and both leave no value. Every other mode carries at least one value, and Set
 * value carries one. */
export const USER_ATTRIBUTE_CHANGE_MODES = [
  'set',
  'clear',
  'add',
  'remove',
  'replace',
] as const;
export const userAttributeChangeModeSchema = z.enum(
  USER_ATTRIBUTE_CHANGE_MODES,
);
export type UserAttributeChangeMode = z.infer<
  typeof userAttributeChangeModeSchema
>;

/** Refuse the values of one mode. B section 8.3: Clear alone carries none, and Set carries one. */
function refuseChangeValues(
  change: { mode: UserAttributeChangeMode; values: readonly unknown[] },
  context: z.RefinementCtx,
): void {
  if (change.mode === 'clear') {
    if (change.values.length === 0) return;
    context.addIssue({
      code: 'custom',
      message: 'A clear carries no value.',
      path: ['values'],
    });
    return;
  }
  if (change.values.length === 0) {
    context.addIssue({
      code: 'custom',
      message: 'A mode other than clear carries a value.',
      path: ['values'],
    });
    return;
  }
  if (change.mode === 'set' && change.values.length !== 1)
    context.addIssue({
      code: 'custom',
      message: 'Set value carries one value.',
      path: ['values'],
    });
}

/** The keys of one attribute change, before its mode rules run. */
const changeShape = {
  schemaName: attributeText,
  fieldName: attributeText,
  mode: userAttributeChangeModeSchema,
  values: userAttributeValuesSchema,
};

/** One attribute change of a selection preview (B section 10): the attribute, its mode, and its
 * values. */
export const userAttributeChangeSchema = z
  .strictObject(changeShape)
  .superRefine(refuseChangeValues);
export type UserAttributeChange = z.infer<typeof userAttributeChangeSchema>;

/** The changes of one preview, with each attribute once. The account holds at most 100 attributes
 * over all categories (B section 5). */
export const userAttributeChangesSchema = z
  .array(userAttributeChangeSchema)
  .min(1)
  .max(USER_ATTRIBUTE_FIELD_LIMIT)
  .refine(
    (changes) =>
      new Set(
        changes.map(
          (change) => `${change.schemaName}\u0000${change.fieldName}`,
        ),
      ).size === changes.length,
    { message: 'An attribute occurs once.' },
  );
export type UserAttributeChanges = z.infer<typeof userAttributeChangesSchema>;

/** The selection preview request of B section 10. It copies the device form: the grid, its tab,
 * and the changes. */
export const userAttributePreviewRequestSchema = z.strictObject({
  gridId: userSelectionKeySchema.shape.gridId,
  tabId: userSelectionKeySchema.shape.tabId,
  changes: userAttributeChangesSchema,
});
export type UserAttributePreviewRequest = z.infer<
  typeof userAttributePreviewRequestSchema
>;

/** One edit of an edit list (B section 10): the user, the C1 attribute ID, the change, and the
 * value that the person saw when the edit began. */
export const userAttributeEditSchema = z
  .strictObject({
    userId,
    /** The C1 ID of the attribute (design C1). */
    attribute: userAttributeKeySchema,
    mode: userAttributeChangeModeSchema,
    values: userAttributeValuesSchema,
    /** The observed value when the edit began, or null when the attribute held none. */
    baselineValue: userAttributeRowValueSchema.nullable(),
  })
  .superRefine(refuseChangeValues);
export type UserAttributeEdit = z.infer<typeof userAttributeEditSchema>;

/** The edits of one save: 1 to 2,500 edits on at most 500 users, each edit once (E17). */
export const userAttributeEditsSchema = z
  .array(userAttributeEditSchema)
  .min(1)
  .max(USER_ATTRIBUTE_EDITS_LIMIT)
  .refine(
    (edits) =>
      new Set(edits.map((edit) => edit.userId)).size <= USER_BY_IDS_LIMIT,
    { message: `An edit list holds at most ${USER_BY_IDS_LIMIT} users.` },
  )
  .refine(
    (edits) =>
      new Set(edits.map((edit) => `${edit.userId}\u0000${edit.attribute}`))
        .size === edits.length,
    { message: 'A user and attribute occur once.' },
  );
export type UserAttributeEdits = z.infer<typeof userAttributeEditsSchema>;

/** The edit-list preview request of B section 10. Each edit carries its own baseline. */
export const userAttributeEditPreviewRequestSchema = z.strictObject({
  edits: userAttributeEditsSchema,
});
export type UserAttributeEditPreviewRequest = z.infer<
  typeof userAttributeEditPreviewRequestSchema
>;

/**
 * One entered value before the category cache names its info type. The route checks each value
 * against that info type, so a refused value answers 422 with its label and rule (B section 8.1,
 * B section 13). The contract above stays the wire rule; this shape only defers the value rule.
 */
export const userAttributeRequestValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
]);
export type UserAttributeRequestValue = z.infer<
  typeof userAttributeRequestValueSchema
>;

/** The entered values of one request, before the field check. Google's largest list holds 150. */
export const userAttributeRequestValuesSchema = z
  .array(userAttributeRequestValueSchema)
  .max(USER_ATTRIBUTE_VALUES_LIMIT);

/** One entered value or list of a request, before the field check. */
export const userAttributeRequestRowValueSchema = z.union([
  userAttributeRequestValueSchema,
  userAttributeRequestValuesSchema.min(1),
]);

/** One attribute change with the same shape as the wire rule, before the field check. */
export const userAttributeChangeRequestSchema = z
  .strictObject({
    schemaName: attributeText,
    fieldName: attributeText,
    mode: userAttributeChangeModeSchema,
    values: userAttributeRequestValuesSchema,
  })
  .superRefine(refuseChangeValues);

/** One edit with the same shape as the wire rule, before the field check. */
export const userAttributeEditRequestSchema = z
  .strictObject({
    userId,
    attribute: userAttributeKeySchema,
    mode: userAttributeChangeModeSchema,
    values: userAttributeRequestValuesSchema,
    baselineValue: userAttributeRequestRowValueSchema.nullable(),
  })
  .superRefine(refuseChangeValues);

/** The selection preview request before the field check of each value. */
export const userAttributePreviewRequestShapeSchema = z.strictObject({
  gridId: userSelectionKeySchema.shape.gridId,
  tabId: userSelectionKeySchema.shape.tabId,
  changes: z
    .array(userAttributeChangeRequestSchema)
    .min(1)
    .max(USER_ATTRIBUTE_FIELD_LIMIT)
    .refine(
      (changes) =>
        new Set(
          changes.map(
            (change) => `${change.schemaName}\u0000${change.fieldName}`,
          ),
        ).size === changes.length,
      { message: 'An attribute occurs once.' },
    ),
});
export type UserAttributePreviewRequestShape = z.infer<
  typeof userAttributePreviewRequestShapeSchema
>;

/** The edit-list preview request before the field check of each value. */
export const userAttributeEditPreviewRequestShapeSchema = z.strictObject({
  edits: z
    .array(userAttributeEditRequestSchema)
    .min(1)
    .max(USER_ATTRIBUTE_EDITS_LIMIT)
    .refine(
      (edits) =>
        new Set(edits.map((edit) => edit.userId)).size <= USER_BY_IDS_LIMIT,
      { message: `An edit list holds at most ${USER_BY_IDS_LIMIT} users.` },
    )
    .refine(
      (edits) =>
        new Set(edits.map((edit) => `${edit.userId}\u0000${edit.attribute}`))
          .size === edits.length,
      { message: 'A user and attribute occur once.' },
    ),
});
export type UserAttributeEditPreviewRequestShape = z.infer<
  typeof userAttributeEditPreviewRequestShapeSchema
>;

/** The two sources of a value preview (B section 10). A selection reads the cached values, and an
 * edit list carries a baseline for each edit. */
export const userAttributePreviewSourceSchema = z.enum([
  'selection',
  'edit-list',
]);
export type UserAttributePreviewSource = z.infer<
  typeof userAttributePreviewSourceSchema
>;

/** The four dispositions of one preview row (B section 8.4). C equals R gives Unchanged, C
 * differs from B gives Conflict, and every other row is Eligible. `excluded` has one cause,
 * `outside-write-scope`, so the target row gains no reason field. */
export const userAttributeDispositionSchema = z.enum([
  'eligible',
  'unchanged',
  'conflict',
  'excluded',
]);
export type UserAttributeDisposition = z.infer<
  typeof userAttributeDispositionSchema
>;

/** The preview summary of B section 10. Its counts cover the frozen users. */
export const userAttributePreviewSchema = z
  .strictObject({
    previewId: z.uuid(),
    source: userAttributePreviewSourceSchema,
    /** The frozen changes, in contract order. An edit list answers null, because each of its rows
     * carries its own request. */
    changes: userAttributeChangesSchema.nullable(),
    /** The number of eligible user-attribute rows that the confirm writes. */
    attributeChanges: count,
    selected: count,
    eligible: count,
    unchanged: count,
    conflicts: count,
    excluded: count,
    oldestObservedAt: timestamp.nullable(),
    stale: z.boolean(),
    preparedAt: timestamp,
    expiresAt: timestamp,
    manifestDigest,
  })
  .refine(
    (preview) =>
      preview.selected ===
      preview.eligible +
        preview.unchanged +
        preview.conflicts +
        preview.excluded,
    { message: 'The selected count sums its dispositions.' },
  )
  .refine(
    (preview) =>
      (preview.source === 'selection') === (preview.changes !== null),
    {
      message:
        'A selection preview carries its changes, and an edit list carries none.',
    },
  );
export type UserAttributePreview = z.infer<typeof userAttributePreviewSchema>;

/** One frozen preview row of B section 10: the user, the attribute, its current value, the value
 * that the confirm writes, and the disposition. */
export const userAttributeTargetSchema = z.strictObject({
  userId,
  /** The user name of the cache (UM state 09). A row whose user left the cache carries null. */
  userName: z.string().max(4096).nullable().optional(),
  primaryEmail: z.email().max(254),
  /** The C1 ID of the attribute (design C1). */
  attribute: userAttributeKeySchema,
  /** The value that the preview read, or null when the attribute holds none. */
  currentValue: userAttributeRowValueSchema.nullable(),
  /** The value that the confirm writes, or null for a removal. */
  newValue: userAttributeRowValueSchema.nullable(),
  disposition: userAttributeDispositionSchema,
  /** When Campus Commander last read the user from Google. */
  observedAt: timestamp.nullable(),
});
export type UserAttributeTarget = z.infer<typeof userAttributeTargetSchema>;

/** One targets page. The route caps a page at 1,000 rows. */
export const userAttributeTargetsSchema = z
  .array(userAttributeTargetSchema)
  .max(1000);

/** The answer of `GET /api/users/attribute-previews/{previewId}/targets` (B section 10). */
export const userAttributeTargetsPageSchema = z.strictObject({
  targets: userAttributeTargetsSchema,
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type UserAttributeTargetsPage = z.infer<
  typeof userAttributeTargetsPageSchema
>;

/** The confirm body of B section 10: `{ manifestDigest, acknowledged: true }`. */
export const userAttributePreviewConfirmRequestSchema = z.strictObject({
  manifestDigest,
  acknowledged: z.literal(true),
});
export type UserAttributePreviewConfirmRequest = z.infer<
  typeof userAttributePreviewConfirmRequestSchema
>;

/** The receipt of a value preview confirm. It names the `UAT-` job and its counts. */
export const userAttributeJobReceiptSchema = z
  .strictObject({
    jobId: z.uuid(),
    displayId: jobDisplayIdSchema,
    status: z.literal('accepted'),
    /** The eligible users, one operation each (B section 7.2). */
    userCount: count,
    /** The distinct attributes that the job writes. */
    changeCount: count,
  })
  .refine((receipt) => receipt.displayId.startsWith('UAT-'), {
    message: 'A value job carries a UAT display ID.',
  });
export type UserAttributeJobReceipt = z.infer<
  typeof userAttributeJobReceiptSchema
>;

/**
 * The drafted text of a failed value operation (UM notes question 7, design cards K24 and J4). Each
 * failure code that a value job stores on a user has a sentence here. A code without a draft, or a
 * code that the job names in its Google answer alone, falls back to the Google reason.
 */
const USER_ATTRIBUTE_FAILURE_TEXT: Readonly<Record<string, string>> = {
  'not-found': 'Google could not find this user.',
  'credential-rejected': 'Google rejected the connection credential.',
  'delegation-not-authorized':
    'Google did not authorize the delegated account.',
  'api-not-enabled': 'The Google Admin SDK is not enabled for this domain.',
  'policy-restricted': 'Google policy restricts this change.',
  'scope-mismatch': 'The Google connection does not hold the required scopes.',
  'permission-denied': 'Google denied this change for the user.',
  quota: 'Google refused the change after repeated quota retries.',
  'provider-unavailable': 'Google was unavailable.',
  'network-failure': 'The network failed before Google answered.',
  'invalid-response':
    'Campus Commander could not confirm this change in Google.',
  'wrong-customer': 'The Google connection belongs to another customer.',
  'request-failed': 'Google refused the change.',
  'key-unavailable': 'The stored connection credential is unavailable.',
  interrupted: 'The job stopped before it wrote this user.',
  'permission-changed':
    'The permission to set attributes changed before this user was written.',
  'connection-changed':
    'The Google connection changed before this user was written.',
};

/** The text of one value failure code, or the Google reason when the code has no draft. */
export function userAttributeFailureText(
  failure: string,
  googleReason: string | null = null,
): string | null {
  return USER_ATTRIBUTE_FAILURE_TEXT[failure] ?? googleReason;
}

/** The five stored actions of an account job, which the preview routes accept (S4 design section 1).
 * The password reset has its own job type and its own route. */
export const USER_ACCOUNT_PREVIEW_ACTIONS = [
  'suspend',
  'reactivate',
  'move-org-unit',
  'sign-out',
  'require-password-change',
] as const;
export const userAccountPreviewActionSchema = z.enum(
  USER_ACCOUNT_PREVIEW_ACTIONS,
);
export type UserAccountPreviewAction = z.infer<
  typeof userAccountPreviewActionSchema
>;

/** The six stored account actions of S4 design section 1, in table order. */
export const USER_ACCOUNT_ACTIONS = [
  ...USER_ACCOUNT_PREVIEW_ACTIONS,
  'reset-password',
] as const;
export const userAccountActionSchema = z.enum(USER_ACCOUNT_ACTIONS);
export type UserAccountAction = z.infer<typeof userAccountActionSchema>;

/** The phrases that a selection types to confirm, by stored action (D8). Every other confirm takes
 * no phrase. `cc.begin_user_account_confirm` compares the same two texts. */
export const USER_ACCOUNT_CONFIRM_PHRASES = {
  suspend: 'SUSPEND',
  'sign-out': 'SIGN OUT',
} as const;

const accountRequest = {
  action: userAccountPreviewActionSchema,
  /** The destination path of Move, or null for each other action. */
  destination: orgUnitPath.nullable(),
};
const destinationFollowsAction = (value: {
  readonly action: UserAccountPreviewAction;
  readonly destination: string | null;
}): boolean =>
  (value.action === 'move-org-unit') === (value.destination !== null);
const destinationRule = { message: 'Only a move carries a destination.' };

/** The body of `POST /api/users/account-previews`: the server-side selection of one tab, or one
 * user. The browser sends no user list. */
export const userAccountPreviewRequestSchema = z
  .union([
    z.strictObject({ ...userSelectionKeySchema.shape, ...accountRequest }),
    z.strictObject({ userId, ...accountRequest }),
  ])
  .refine(destinationFollowsAction, destinationRule);
export type UserAccountPreviewRequest = z.infer<
  typeof userAccountPreviewRequestSchema
>;

/** The answer of `POST /api/users/account-previews`: the counts, the digest, and the expiry. */
export const userAccountPreviewSchema = z
  .strictObject({
    previewId: z.uuid(),
    source: z.enum(['selection', 'one-user']),
    action: userAccountPreviewActionSchema,
    destination: orgUnitPath.nullable(),
    preparedAt: timestamp,
    expiresAt: timestamp,
    digest: manifestDigest,
    selected: count,
    proposed: count,
    excluded: count,
    outside: count,
    googleAdministrators: count,
  })
  .refine(
    (preview) => preview.selected === preview.proposed + preview.excluded,
    { message: 'The selected count sums proposed and excluded.' },
  )
  .refine((preview) => preview.outside <= preview.excluded, {
    message: 'The outside count is at most the excluded count.',
  })
  .refine((preview) => preview.googleAdministrators <= preview.proposed, {
    message: 'Google administrators count proposed users only.',
  })
  .refine(
    (preview) =>
      preview.action !== 'reactivate' || preview.googleAdministrators === 0,
    { message: 'Reactivate counts no Google administrator.' },
  )
  .refine(destinationFollowsAction, destinationRule);
export type UserAccountPreview = z.infer<typeof userAccountPreviewSchema>;

/** The five exclusion reasons of design section 2, in table order. */
export const USER_ACCOUNT_EXCLUSION_REASONS = [
  'outside-write-scope',
  'connection-account',
  'already-suspended',
  'already-active',
  'already-in-org-unit',
] as const;
export const userAccountExclusionReasonSchema = z.enum(
  USER_ACCOUNT_EXCLUSION_REASONS,
);
export type UserAccountExclusionReason = z.infer<
  typeof userAccountExclusionReasonSchema
>;

/** The three target views of `GET /api/users/account-previews/{previewId}/targets`. */
export const USER_ACCOUNT_TARGET_VIEWS = [
  'all',
  'proposed',
  'excluded',
] as const;
export const userAccountTargetViewSchema = z.enum(USER_ACCOUNT_TARGET_VIEWS);
export type UserAccountTargetView = z.infer<typeof userAccountTargetViewSchema>;

/** The Google administrator warning of a target row. It excludes nobody. */
export const userAccountGoogleRoleSchema = z.enum(['super', 'delegated']);
export type UserAccountGoogleRole = z.infer<typeof userAccountGoogleRoleSchema>;

/** One account value: the `suspended` flag for Suspend and Reactivate, a path for Move, or null for
 * the two actions without a value. */
export const userAccountValueSchema = z.union([
  z.boolean(),
  orgUnitPath,
  z.null(),
]);
export type UserAccountValue = z.infer<typeof userAccountValueSchema>;

/** One frozen row of an account preview (S4 design section 2). A row holds a reason exactly when the
 * preview excludes the user, so a null reason marks a proposed user. */
export const userAccountTargetSchema = z.strictObject({
  userId,
  /** The user name of the cache, or null when the user left the cache. */
  userName: z.string().max(4096).nullable(),
  primaryEmail: z.email().max(254),
  orgUnitPath,
  /** The warning of D7, or null for Reactivate and a user without an admin role. */
  googleRole: userAccountGoogleRoleSchema.nullable(),
  /** The value that the preview read. */
  currentValue: userAccountValueSchema,
  /** The value that the job writes. */
  newValue: userAccountValueSchema,
  /** The reason that excludes the user, or null when the action proposes it. */
  reason: userAccountExclusionReasonSchema.nullable(),
});
export type UserAccountTarget = z.infer<typeof userAccountTargetSchema>;

/** The answer of `GET /api/users/account-previews/{previewId}/targets`. */
export const userAccountTargetsPageSchema = z.strictObject({
  targets: z.array(userAccountTargetSchema).max(1000),
  nextCursor: z.string().min(1).max(1024).nullable(),
});
export type UserAccountTargetsPage = z.infer<
  typeof userAccountTargetsPageSchema
>;

/** The confirm body of an account preview: `{ digest, typedPhrase }`. The caller trims the
 * phrase. */
export const userAccountPreviewConfirmRequestSchema = z.strictObject({
  digest: manifestDigest,
  typedPhrase: z.string().max(64).nullable(),
});
export type UserAccountPreviewConfirmRequest = z.infer<
  typeof userAccountPreviewConfirmRequestSchema
>;

/** The receipt of an account preview confirm. It names the `UAC-` job. */
export const userAccountJobReceiptSchema = z
  .strictObject({
    jobId: z.uuid(),
    displayId: jobDisplayIdSchema,
  })
  .refine((receipt) => receipt.displayId.startsWith('UAC-'), {
    message: 'An account job carries a UAC display ID.',
  });
export type UserAccountJobReceipt = z.infer<typeof userAccountJobReceiptSchema>;

/** The refusal names of the account action list (design section 2). */
export const USER_ACCOUNT_REFUSALS = [
  'connection-account',
  'google-administrator',
  'campus-commander-account',
] as const;
export const userAccountRefusalSchema = z.enum(USER_ACCOUNT_REFUSALS);
export type UserAccountRefusal = z.infer<typeof userAccountRefusalSchema>;

/** One entry of the account action list: the action and its refusal, or null. */
export const userAccountActionEntrySchema = z.strictObject({
  action: userAccountActionSchema,
  refusal: userAccountRefusalSchema.nullable(),
});
export type UserAccountActionEntry = z.infer<
  typeof userAccountActionEntrySchema
>;

/** The answer of `GET /api/users/:userId/account-actions`: zero to five entries. Each action
 * occurs at most once, and Suspend and Reactivate never occur together. */
export const userAccountActionsSchema = z.strictObject({
  actions: z
    .array(userAccountActionEntrySchema)
    .max(5)
    .refine(
      (entries) =>
        new Set(entries.map((entry) => entry.action)).size === entries.length,
      { message: 'Each action occurs at most once.' },
    )
    .refine(
      (entries) =>
        !(
          entries.some((entry) => entry.action === 'suspend') &&
          entries.some((entry) => entry.action === 'reactivate')
        ),
      { message: 'Suspend and Reactivate never occur together.' },
    ),
});
export type UserAccountActions = z.infer<typeof userAccountActionsSchema>;

/** One entry of the account job item. The email is the cached address at the preview. Both values
 * are booleans for Suspend and Reactivate, paths for Move, and null for the two other actions. */
export const userAccountJobEntrySchema = z
  .strictObject({
    primaryEmail: z.email().max(254),
    action: userAccountPreviewActionSchema,
    before: userAccountValueSchema,
    after: userAccountValueSchema,
  })
  .refine(
    (entry) => {
      if (entry.action === 'suspend' || entry.action === 'reactivate')
        return (
          typeof entry.before === 'boolean' && typeof entry.after === 'boolean'
        );
      if (entry.action === 'move-org-unit')
        return (
          typeof entry.before === 'string' && typeof entry.after === 'string'
        );
      return entry.before === null && entry.after === null;
    },
    { message: 'The action decides the item values.' },
  );
export type UserAccountJobEntry = z.infer<typeof userAccountJobEntrySchema>;

/** One jobConfig item of the account job at data key `users`: `{ "<userId>": entry }`. */
export const userAccountJobItemSchema = z
  .record(userId, userAccountJobEntrySchema)
  .refine((item) => Object.keys(item).length === 1, {
    message: 'An account job item names one user.',
  });
export type UserAccountJobItem = z.infer<typeof userAccountJobItemSchema>;

/** The drafted text of a failed account operation. It takes the text of the value job for each code
 * except two. One of those texts names attributes, and the value job has no `account-protected`. */
const USER_ACCOUNT_FAILURE_TEXT: Readonly<Record<string, string>> = {
  ...USER_ATTRIBUTE_FAILURE_TEXT,
  'permission-changed':
    'The permission for this action changed before this user was changed.',
  'account-protected': 'This account is protected.',
};

/** The text of one account failure code, or the Google reason when the code has no draft. */
export function userAccountFailureText(
  failure: string,
  googleReason: string | null = null,
): string | null {
  return USER_ACCOUNT_FAILURE_TEXT[failure] ?? googleReason;
}

/** The length limits that Google documents for a password (S4 design section 3.2). */
export const USER_PASSWORD_MIN_LENGTH = 8;
export const USER_PASSWORD_MAX_LENGTH = 100;

/** The body of `POST /api/users/password-resets` (S4 design section 3). It names one user, so no
 * reset takes a selection. The password is printable ASCII with the space, and nothing changes or
 * trims it. */
export const userPasswordResetRequestSchema = z.strictObject({
  /** The one key of the reset. A repeated request with this ID never sends again. */
  requestId: z.uuid(),
  userId,
  password: z
    .string()
    .min(USER_PASSWORD_MIN_LENGTH)
    .max(USER_PASSWORD_MAX_LENGTH)
    .regex(/^[ -~]*$/),
  changeAtNextSignIn: z.boolean(),
});
export type UserPasswordResetRequest = z.infer<
  typeof userPasswordResetRequestSchema
>;

/** The outcomes of one reset (S4 design section 4). Nothing turns `unknown` into `done`. */
export const USER_PASSWORD_RESET_OUTCOMES = [
  'running',
  'done',
  'failed',
  'unknown',
] as const;
export const userPasswordResetOutcomeSchema = z.enum(
  USER_PASSWORD_RESET_OUTCOMES,
);
export type UserPasswordResetOutcome = z.infer<
  typeof userPasswordResetOutcomeSchema
>;

/** The answer of both reset routes. It names no job and no user, and it holds no password. */
export const userPasswordResetSchema = z.strictObject({
  outcome: userPasswordResetOutcomeSchema,
  reason: jobFailureSchema.nullable(),
  /** The protection that refused the user, with the reason `account-protected` alone. */
  refusal: userAccountRefusalSchema.nullable(),
});
export type UserPasswordReset = z.infer<typeof userPasswordResetSchema>;

/** The drafted reset texts, by outcome. The account texts of these codes name a new state or a job
 * that wrote a user, and a reset has neither. */
const USER_PASSWORD_RESET_QUOTA_TEXT =
  'Google refused the new password because of too many requests.';
/** The text of an Unknown reset for every code outside the keep list. Google can hold the new
 * password after an Unknown reset, so the row names no refusal. */
const USER_PASSWORD_RESET_UNKNOWN_TEXT =
  'Google did not confirm the new password.';
/** The codes of an Unknown reset that keep the present text: a lost process, a missing answer, a
 * server fault, or an unreadable answer. Each other code takes the Unknown text. */
const USER_PASSWORD_RESET_UNKNOWN_KEPT_CODES: ReadonlySet<string> = new Set([
  'interrupted',
  'network-failure',
  'provider-unavailable',
  'invalid-response',
]);
const USER_PASSWORD_RESET_FAILURE_TEXT: Readonly<
  Partial<Record<UserPasswordResetOutcome, Readonly<Record<string, string>>>>
> = {
  failed: {
    interrupted: 'Campus Commander stopped before it sent the new password.',
    'invalid-response': 'Google did not return the data for this user.',
    quota: USER_PASSWORD_RESET_QUOTA_TEXT,
  },
  unknown: {
    interrupted: 'Campus Commander stopped before it recorded the result.',
  },
};

/** The text of one reset, or null for a reset without a reason. Each other code takes the text of
 * the account actions, except an Unknown reset, which names no refusal. */
export function userPasswordResetFailureText(
  outcome: UserPasswordResetOutcome,
  reason: string | null,
): string | null {
  if (reason === null) return null;
  if (
    outcome === 'unknown' &&
    !USER_PASSWORD_RESET_UNKNOWN_KEPT_CODES.has(reason)
  )
    return USER_PASSWORD_RESET_UNKNOWN_TEXT;
  return (
    USER_PASSWORD_RESET_FAILURE_TEXT[outcome]?.[reason] ??
    userAccountFailureText(reason)
  );
}
