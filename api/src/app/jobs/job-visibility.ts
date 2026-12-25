import {
  isAuthorized,
  type SessionResponse,
} from '@campus/application-contracts';

/**
 * OU access S3-B4: the one place for the API job visibility SQL text, and the TypeScript answer
 * of whether a session sees every job (design sections 3.8 and 3.10; card scope items 1 and 3).
 *
 * A read of one job calls `cc.job_visible` with the requester and the recorded paths of the job.
 * A read that tests many job rows resolves the viewer once per statement in a `MATERIALIZED` CTE
 * and calls `cc.job_in_view` for each row. No other API file repeats the test.
 */

/**
 * True when the session sees every job: coverage `all` of `jobs:read` or `jobs:manage` in the
 * session identity, or `audit:read` at platform scope. It reads no other grant (design 3.8).
 * A person with a root collection gets false here, and the SQL rule gives that person every job.
 */
export function seesEveryJob(session: SessionResponse): boolean {
  if (
    session.identity.assetCoverage.some(
      (entry) =>
        (entry.action === 'jobs:read' || entry.action === 'jobs:manage') &&
        entry.coverage === 'all',
    )
  )
    return true;
  return isAuthorized(session.identity.grants, 'audit:read', {
    kind: 'platform',
  });
}

/** `cc.job_visible` for one job row aliased `alias` (design 3.8, the five-argument form). */
export function jobVisibleSql(options: {
  actor: string;
  version: string;
  customer: string;
  alias?: string;
}): string {
  const alias = options.alias ?? 'j';
  return `cc.job_visible(${options.actor},${options.version},${options.customer},${alias}.requested_by,${alias}.target_org_unit_paths)`;
}

/**
 * The `MATERIALIZED` CTE that resolves `cc.job_viewer` once for every statement that tests many
 * job rows. The caller adds `CROSS JOIN job_viewer` to the statement.
 */
export function jobViewerCteSql(actor: string, version: string): string {
  return `job_viewer AS MATERIALIZED (SELECT cc.job_viewer(${actor},${version},ARRAY['jobs:read','jobs:manage']) AS state)`;
}

/** The job visibility test of many job rows through the one resolved viewer. */
export function jobInViewSql(alias = 'j'): string {
  return `cc.job_in_view(job_viewer.state,${alias}.requested_by,${alias}.target_org_unit_paths)`;
}

/**
 * The file rule of one job row and one execution (user export design section 10, rulings R32 and
 * R37 (a)). It decides the file route and the `canDownload` answer of the job page.
 *
 * `cc.job_file_visible` gives the requester each file of the job. A run reads with the access of its
 * `run_subject`, so a run of another person can hold an entity outside the access of the requester.
 * For such a run, the requester needs the read action for each target OrgUnit, as each other person
 * does. A NULL `run_subject` is a system schedule and counts as another person.
 *
 * The first branch must stay the first one. It answers false for a disabled person and for an old
 * permission version, and `cc.asset_coverage` raises an error for an old version.
 */
export function jobFileVisibleSql(options: {
  actor: string;
  version: string;
  execution: string;
  alias?: string;
}): string {
  const { actor, version, execution } = options;
  const alias = options.alias ?? 'j';
  const paths = `${alias}.target_org_unit_paths`;
  const read = `(CASE ${alias}.entity_type WHEN 'user' THEN 'users:read' WHEN 'device' THEN 'devices:read' END)`;
  return `(CASE
    WHEN cc.job_file_visible(${actor},${version},${alias}.job_id) IS NOT TRUE THEN false
    WHEN ${alias}.requested_by<>${actor} THEN true
    WHEN ${execution} IS NULL OR EXISTS(SELECT 1 FROM cc.job_executions run
      WHERE run.execution_id=${execution} AND run.run_subject=${actor}) THEN true
    WHEN COALESCE(cardinality(${paths}),0)=0 THEN cc.asset_covers_domain(${actor},${version},${read})
    ELSE cc.asset_coverage(${actor},${version},${read})='all' OR NOT EXISTS(
      SELECT 1 FROM unnest(${paths}) AS target(path)
      WHERE NOT EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=${actor} AND s.action=${read} AND s.org_unit_path=target.path))
    END)`;
}

/**
 * The `canCancel` column of one job header row: the job has a type, and a viewer of `jobs:manage`
 * alone passes `cc.job_in_view` with the requester and the recorded paths (design 3.10 item 3,
 * card scope item 5). The job state does not matter. No request stops a password reset, so its job
 * answers false for each person (S4 design section 1).
 */
export function jobCanCancelSql(
  actor: string,
  version: string,
  alias = 'j',
): string {
  return `(${alias}.type IS NOT NULL AND ${alias}.type<>'userPasswordReset' AND cc.job_in_view(cc.job_viewer(${actor},${version},ARRAY['jobs:manage']),${alias}.requested_by,${alias}.target_org_unit_paths))`;
}

/**
 * The `canManage` column of one schedule row: the person created the schedule, or a viewer of
 * `jobs:manage` alone passes `cc.job_in_view` with a NULL requester and the recorded paths of the
 * job (design 3.7 item 8, card scope item 6). The NULL matters: the requester of the job does not
 * manage a schedule of another person.
 *
 * This form is for a statement that reads one job row.
 */
export function jobScheduleCanManageSql(
  actor: string,
  version: string,
  alias = 'j',
): string {
  return `(s.created_by=${actor} OR cc.job_in_view(cc.job_viewer(${actor},${version},ARRAY['jobs:manage']),NULL::uuid,${alias}.target_org_unit_paths))`;
}

/**
 * The `canManage` column of one schedule list row. The list resolves the viewer once in its
 * `MATERIALIZED` CTE, so this expression derives the `jobs:manage` viewer state from that one
 * resolution instead of calling `cc.job_viewer` a second time.
 */
export function jobScheduleCanManageFromViewerSql(
  version: string,
  alias = 'j',
): string {
  return `(s.created_by=(job_viewer.state).actor OR cc.job_in_view(CASE WHEN (job_viewer.state).enabled THEN ROW((job_viewer.state).actor,true,cc.asset_covers_domain((job_viewer.state).actor,${version},'jobs:manage'),ARRAY['jobs:manage'],(job_viewer.state).assignments)::cc.job_viewer_state ELSE job_viewer.state END,NULL::uuid,${alias}.target_org_unit_paths))`;
}
