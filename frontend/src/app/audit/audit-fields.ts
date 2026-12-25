import {
  securityEventSchema,
  type AuditEntityOutcome,
  type AuditRecordActionRow,
  type AuditRecordJobRow,
  type AuditRecordPerson,
  type EntityType,
  type JobSummary,
  type SecurityEvent,
} from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';
import {
  OUTCOME_LABELS,
  outcomeTone,
  type OutcomeTone,
} from '../jobs/job-detail-fields';
import {
  ENTITY_TYPE_LABELS,
  formatFilterTime,
  otherCounts,
  scopeLabel,
} from '../jobs/job-fields';

/** The Audit records entry and page need `audit:read` at platform scope (design section 6). */
export function auditReadable(auth: InstanceType<typeof AuthStore>): boolean {
  return auth.can('audit:read', { kind: 'platform' });
}

export type AuditSource = 'jobs' | 'actions';

export type AuditFilter =
  | { field: 'source'; value: AuditSource }
  | { field: 'entityType'; value: EntityType }
  | { field: 'entityId'; value: string }
  | { field: 'dateRange'; from: string | null; to: string | null }
  | { field: 'owner'; id: string; displayName: string }
  | { field: 'actionType'; values: SecurityEvent[] };

export type AuditFilterFieldId = AuditFilter['field'];
export type AuditFilterKind =
  | 'source'
  | 'entityType'
  | 'text'
  | 'range'
  | 'person'
  | 'actionType';

export interface AuditFilterField {
  id: AuditFilterFieldId;
  label: string;
  kind: AuditFilterKind;
}

/** The six server filters with the owner labels of notes pick 9. */
export const AUDIT_FILTER_FIELDS: readonly AuditFilterField[] = [
  { id: 'source', label: 'Jobs or actions', kind: 'source' },
  { id: 'entityType', label: 'Entity type', kind: 'entityType' },
  { id: 'entityId', label: 'Entity ID', kind: 'text' },
  { id: 'dateRange', label: 'Date range', kind: 'range' },
  { id: 'owner', label: 'Job owner', kind: 'person' },
  { id: 'actionType', label: 'Action type', kind: 'actionType' },
];

export const AUDIT_FILTER_SOURCES: readonly AuditSource[] = ['jobs', 'actions'];

export const AUDIT_SOURCE_LABELS: Readonly<Record<AuditSource, string>> = {
  jobs: 'Jobs',
  actions: 'Actions',
};

/** Every event name of the Action type filter, in schema order. */
export const AUDIT_EVENTS: readonly SecurityEvent[] =
  securityEventSchema.options;

/**
 * One label per `securityEventSchema` name (Build rulings 12 and 13). The drawn labels win;
 * every other label is drafted for owner review.
 */
export const EVENT_LABELS: Readonly<Record<SecurityEvent, string>> = {
  'login-started': 'Sign-in started',
  'login-succeeded': 'Sign-in',
  'login-denied': 'Sign-in denied',
  logout: 'Sign-out',
  'access-denied': 'Access denied',
  'session-expired': 'Session expired',
  'access-granted': 'Access granted',
  'access-revoked': 'Access revoked',
  'identity-replaced': 'Identity replaced',
  'diagnostic-started': 'Diagnostic started',
  'diagnostic-passed': 'Diagnostic passed',
  'diagnostic-failed': 'Diagnostic failed',
  'preferences-changed': 'Preferences changed',
  'platform-administrator-confirmed': 'Platform administrator confirmed',
  'grants-changed': 'Permissions changed',
  'principal-disabled': 'Account disabled',
  'principal-enabled': 'Account enabled',
  'invitation-created': 'Invitation created',
  'invitation-redeemed': 'Invitation redeemed',
  'invitation-confirmed': 'Invitation confirmed',
  'invitation-revoked': 'Invitation revoked',
  'invitation-expired': 'Invitation expired',
  'customer-confirmed': 'Customer confirmed',
  'customer-settings-changed': 'Customer settings changed',
  'connection-staged': 'Connection staged',
  'connection-stage-failed': 'Connection setup failed',
  'connection-stage-expired': 'Connection setup expired',
  'connection-token-renewed': 'Connection token renewed',
  'connection-token-failed': 'Connection token failed',
  'connection-authorized': 'Google connection authorized',
  'connection-replaced': 'Google connection replaced',
  'connection-revoked': 'Google connection revoked',
  'connection-checked': 'Google connection checked',
  'credential-key-rotated': 'Credential key rotated',
  'school-scope-changed': 'School access changed',
  'recovery-required': 'Recovery required',
  'job-cancel-requested': 'Job cancellation requested',
  'device-import-executed': 'Device import executed',
  'drive-settings-changed': 'Google Drive settings changed',
  'role-changed': 'Role changed',
  'collection-changed': 'Collection changed',
  'assignment-changed': 'Assignment changed',
  'org-units-refreshed': 'OrgUnits refreshed',
  'customer-time-zone-changed': 'Time zone changed',
  'job-schedule-changed': 'Schedule changed',
  'job-settings-changed': 'Job settings changed',
};

/**
 * The What text of a platform action row. Schedule events keep one event type and read the
 * change from the detail code (Build rulings 12 and 13, eng-lead ruling 6A).
 */
export function auditActionLabel(
  row: Pick<AuditRecordActionRow, 'event' | 'detail'>,
): string {
  if (row.event === 'job-schedule-changed') {
    const detail = row.detail ?? '';
    if (detail.startsWith('created')) return 'Schedule created';
    if (detail.startsWith('changed')) return 'Schedule changed';
    if (detail.startsWith('paused')) return 'Schedule paused';
    if (detail.startsWith('resumed')) return 'Schedule resumed';
    if (detail.startsWith('deleted')) return 'Schedule deleted';
  }
  return EVENT_LABELS[row.event];
}

/** The drafted line of a known detail code (Build ruling 14). Unknown or null draws no line. */
export function auditDetailLine(detail: string | null): string | null {
  if (!detail) return null;
  if (detail === 'paused:permission-changed')
    return 'Paused after a permission change';
  const revision = /^revision:(\d+)$/.exec(detail);
  if (revision) return `Revision ${revision[1]}`;
  const execution = /^execution:(\d+)$/.exec(detail);
  if (execution) return `Execution ${execution[1]}`;
  const access = /^access-version:(\d+)$/.exec(detail);
  if (access) return `Access version ${access[1]}`;
  return null;
}

/**
 * The two Result lines of a job row. The succeeded and the failed count show also at 0 (pick 6).
 * The other counts follow the failed count as in the Jobs list, each only above 0.
 */
export function auditResultLines(
  row: Pick<
    AuditRecordJobRow,
    'succeeded' | 'failed' | 'unknown' | 'skipped' | 'expired' | 'cancelled'
  >,
): [string, string] {
  const count = (value: number) => value.toLocaleString('en-US');
  return [
    `${count(row.succeeded)} succeeded`,
    [`${count(row.failed)} failed`, ...otherCounts(row)].join(' · '),
  ];
}

/** A null owner or actor reads as the system (Build ruling 9). */
export function personName(person: AuditRecordPerson | null): string {
  return person?.displayName ?? 'System';
}

export function entityTypeLabel(entityType: EntityType): string {
  return ENTITY_TYPE_LABELS[entityType];
}

export function auditScopeText(
  row: Pick<AuditRecordJobRow, 'scope' | 'entityType'>,
): string {
  return scopeLabel(
    row as Pick<JobSummary, 'scope' | 'entityType' | 'category'>,
  );
}

/**
 * The target text of a platform action row. A sign-in targets the person who signed in, so a
 * null target label falls back to the actor name (notes pick 7).
 */
export function auditTarget(
  row: Pick<AuditRecordActionRow, 'targetLabel' | 'actor'>,
): string {
  return row.targetLabel ?? row.actor?.displayName ?? '';
}

/** The Entity outcome chip and the job history chip read as the Outcome chip of the job page. */
export function auditOutcomeLabel(outcome: AuditEntityOutcome): string {
  return OUTCOME_LABELS[outcome];
}

export function auditOutcomeTone(outcome: AuditEntityOutcome): OutcomeTone {
  return outcomeTone(outcome);
}

/** The Entity outcome column shows only while an Entity ID filter applies (pick 11). */
export function auditShowOutcome(filters: readonly AuditFilter[]): boolean {
  return filters.some((filter) => filter.field === 'entityId');
}

/** The chip text of one applied filter. */
export function auditFilterLabel(filter: AuditFilter): string {
  switch (filter.field) {
    case 'source':
      return `Jobs or actions: ${AUDIT_SOURCE_LABELS[filter.value]}`;
    case 'entityType':
      return `Entity type: ${ENTITY_TYPE_LABELS[filter.value]}`;
    case 'entityId':
      return `Entity ID: ${filter.value}`;
    case 'dateRange':
      if (filter.from && filter.to)
        return `Date range: ${formatFilterTime(filter.from)} – ${formatFilterTime(filter.to)}`;
      if (filter.from)
        return `Date range: after ${formatFilterTime(filter.from)}`;
      if (filter.to) return `Date range: before ${formatFilterTime(filter.to)}`;
      return 'Date range';
    case 'owner':
      return `Job owner: ${filter.displayName}`;
    case 'actionType':
      return `Action type: ${filter.values
        .map((value) => EVENT_LABELS[value])
        .join(', ')}`;
  }
}

/**
 * The query string of `GET /api/audit/records`. Entity ID always sends `entityType`: the Entity
 * type chip value when one is set, otherwise `device` (Build ruling 11).
 */
export function auditFilterQuery(
  filters: readonly AuditFilter[],
  cursor: string | null,
): string {
  const params = new URLSearchParams();
  let entityType: EntityType | null = null;
  let entityId: string | null = null;
  for (const filter of filters) {
    switch (filter.field) {
      case 'source':
        params.set('source', filter.value);
        break;
      case 'entityType':
        entityType = filter.value;
        break;
      case 'entityId':
        entityId = filter.value;
        break;
      case 'dateRange':
        if (filter.from) params.set('from', filter.from);
        if (filter.to) params.set('to', filter.to);
        break;
      case 'owner':
        params.set('owner', filter.id);
        break;
      case 'actionType':
        if (filter.values.length)
          params.set('actionType', filter.values.join(','));
        break;
    }
  }
  if (entityId !== null) {
    params.set('entityType', entityType ?? 'device');
    params.set('entityId', entityId);
  } else if (entityType !== null) {
    params.set('entityType', entityType);
  }
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export function sameAuditFilters(
  left: readonly AuditFilter[],
  right: readonly AuditFilter[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
