# Audit and Jobs read performance checks

This folder seeds two years at the HIGH volume of `docs/research/audit-technical-design.md` section 9. It adds the OrgUnits, people, and job paths of `docs/research/ou-scoped-access-s2-s3-technical-design.md` section 3.16. It measures `cc.read_audit_records` and the Jobs reads.

## Files

- `seed.sql` seeds one customer with 7,000 devices, 30,000 users, 20 job owners, 1 auditor, 7,840 jobs and executions, 200 `cc.job_schedules` rows, 1,040,000 `cc.entity_job_index` rows, and 150,000 `cc.security_events` rows. It adds 38 OrgUnits, three people, target paths on 7,800 jobs, and 250 `cc.job_detail_items` rows on one inside job. It uses plain INSERT only and leaves every append-only trigger enabled.
- `seed.mjs` runs `seed.sql` as the migration role and asserts the counts.
- `measure.mjs` times `cc.read_audit_records` as the application role on page 1 and page 20, or page 10 for history reads.
- `measure-jobs.mjs` calls the production API classes as the application role. It times the Jobs list page 1 and page 20, the count, the activity panel, the requesters, the schedule list, the job page, its item page, and its executions for the `scoped`, `root-collection`, and `whole-domain` people of the seed.
- `measure-api.mjs` signs in to an `api-e2e` review stack with Chromium and times five cases through `GET /api/audit/records`. Before the cases, it runs an immediate-body and a 650 ms delayed-body control through the same timer and fails if the timer stops before the JSON body decodes.
- `measure-previews.mjs` times the update, command, and status preview selection statements, one update targets page, the OrgUnit picker, and the user value preview selection statement for the `scoped` and `domain` people with 7,000 selected devices and 30,000 selected users.
- `measure-user-previews.mjs` times the user value preview reads of section 3.16 for the `scoped` and `domain` people over 30,000 selected users: the selection preview, the edit preview of 500 users, one 100-target page of a frozen 500-target preview, and the category plan base. It adds one category with a value on every user first, and it times the whole-domain selection statement of the commit before S2-B7 as the base row.

## Scoped people and the job paths

The seed hierarchy has 38 OrgUnits: the root `/`, `/Schools`, 12 schools, and `Students` and `Staff` under each school. Device index i lies in School 1 to 12 by a block of 584 devices. User index i lies in School 1 to 12 by a block of 2,500 users.

The seed adds three principals with issuer `https://perf.example.org`:

- `scoped`: Job Read and the device and user actions over School 1 and School 7. The collection holds both schools with descendants. The seed writes the 72 `cc.access_scope_paths` rows for its 12 actions and 6 paths.
- `root`: Job Read, Device Read, and User Read over a root collection that includes descendants. The seed writes the 114 `cc.access_scope_paths` rows for its 3 actions and 38 paths.
- `domain`: the built-in Asset Super Admin assignment with a null collection. Its `cc.asset_coverage` for `jobs:read` is `all`.

`target_org_unit_paths` follows the "S3 source" column of section 3.8. Device update, device status, device command, and import apply jobs hold the distinct paths of their target devices. User attribute value jobs hold the distinct paths of their target users. User schema change jobs keep NULL. Of the 7,840 jobs, 1,086 lie fully inside the scoped collection, 2,990 lie partly inside it, and 3,724 lie outside it. The other 40 jobs have a NULL path list. The totals of `cc.entity_job_index` (1,040,000) and `cc.security_events` (150,000) do not change.

One `deviceUpdate` job whose paths all lie inside the scoped collection holds 250 `cc.job_detail_items` rows. `measure-jobs.mjs` reads that job for the job read and the item page.

## Run

Use PostgreSQL 18.6 from the pinned image of `deployment/postgres/qualification.json`, apply every migration, and start with no `cc.google_connection` row. Run Node 24.19.0 from the repository root.

Set `PGPASSWORD` in the shell environment to the migration role password.

```sh
export AUDIT_PERF_MIGRATOR_URL='postgresql://cc-migrator@127.0.0.1:<port>/cc-app'
node deployment/postgres/perf/audit/seed.mjs
```

Set `PGPASSWORD` in the shell environment to the application role password.

```sh
export AUDIT_PERF_APP_URL='postgresql://cc-app@127.0.0.1:<port>/cc-app'
node deployment/postgres/perf/audit/measure.mjs --out results.json
```

Each page warms for 3 calls and takes 20 samples. p50 is the median, p95 is the nearest-rank 19th sample, and max is the largest sample. Page 1 passes at p95 at most 300 ms. Page 20, and page 10, passes at p95 at most 300 ms and at most twice the page-1 p95. A filter with fewer than 951 matching rows has no page 20, and the result records that page as unavailable with its matching count.

The Jobs measure calls the production API classes as the application role. It needs no TEMP grant and holds no copied SQL. The reads are the Jobs list pages 1 and 20, the count, the activity panel, the requesters, the schedule list, the job page, its item page, and its executions. They run for the `scoped`, `root-collection`, and `whole-domain` people. The count read times `Jobs.list` with page size 1 and reports the matching total; the count is 1,086 for `scoped` and 7,840 for the other two people.

```sh
AUDIT_PERF_APP_URL='postgresql://cc-app@127.0.0.1:<port>/cc-app' node --import ./libs/application-contracts/test-register.mjs --import ./deployment/postgres/api-types.mjs deployment/postgres/perf/audit/measure-jobs.mjs --out job-results.json
```

Each read in `measure-jobs.mjs` warms for 3 calls, takes 20 samples, and passes at p95 under 1,000 ms. `JobExecutionItemReads` takes a loader double, because the seed holds no job file. The 200 seeded schedules measure the schedule list read. The job page, item page, and executions read the one seeded job inside the scoped collection.

The preview measure runs the S3-B1 seed with 7,000 selected devices. It uses the real SQL builders of the API, so run it with the contracts test register:

```sh
AUDIT_PERF_APP_URL='postgresql://cc-app@127.0.0.1:<port>/cc-app' node --import ./libs/application-contracts/test-register.mjs deployment/postgres/perf/audit/measure-previews.mjs --out preview-results.json
```

`measure-previews.mjs` warms for 3 calls, takes 20 samples, and passes each read at p95 under 1,000 ms. The update, command, and status preview cases time the preview selection statement with the read scope and the per-row write test of its action permissions. The targets page times `DeviceUpdates.targets` on a frozen edit preview with 7,000 Asset tag targets in one 100-target page. The picker times `readOrgUnitTreeScope` over the 38 seeded OrgUnits. The user value preview case times `selectionTargetsSql` over 30,000 selected users with the `users:read` scope and the `users:write` and `users:bulk-actions` write test. The speed table holds one row for the `scoped` person and one row for the whole-domain `domain` person.

`measure-user-previews.mjs` also warms for 3 calls, takes 20 samples, and passes each read at p95 under 1,000 ms. It needs both connection variables, because it adds the `users:schema-manage` action to the scoped role, recomputes the scoped scope, and inserts the `PerfCat` category and its user values before it times the reads. The selection preview times `selectionTargetsSql`. The edit preview times `UsersService.previewUsersByIds` and `UsersService.previewEditValues` for 500 users. The targets page times `UsersService.readValuePreviewTargets` on a frozen 500-target preview. The category plan base times `cc.read_category_plan_base`. The base row times the whole-domain selection statement of the commit before S2-B7.

```sh
node --import ./libs/application-contracts/test-register.mjs \
  --import ./deployment/postgres/api-types.mjs \
  deployment/postgres/perf/audit/measure-user-previews.mjs --out user-preview-results.json
```

The rule is `cc.job_visible(p_actor,p_version,p_customer,p_requested_by,p_paths)`, built from `cc.job_viewer` and `cc.job_in_view`; migration 085 drops the four-argument form. `cc.job_viewer` resolves the enabled principal, whole-domain coverage, the platform Audit admission, and the assignments whose roles grant a requested job action. `cc.job_in_view` checks one assignment against every path with the primary key of `cc.access_scope_paths`. An empty or NULL path list passes only the requester, whole-domain, and Audit cases. Two assignments that cover the paths only together do not count. The multi-row reads use a `MATERIALIZED` CTE that resolves `cc.job_viewer` once for each statement and calls `cc.job_in_view` for each row. The job page, item page, device import reads, and schedule single-row reads call the five-argument `cc.job_visible`. The `rows` field of the list reads is the number of jobs on the page, of the count read the matching total, and of the job page 1.

To measure through the API, start the mock review stack, seed its database through the container, then time the same five audit cases in Chromium:

```sh
npm exec -- nx run api-e2e:client-review-mock --skip-nx-cache
docker ps --format '{{.Names}}' | grep cc-phase2-db
docker exec -i <db-container> psql -U cc-migrator -d cc-app -v ON_ERROR_STOP=1 < deployment/postgres/perf/audit/seed.sql
AUDIT_PERF_API_URL='https://127.0.0.1:<port>' node deployment/postgres/perf/audit/measure-api.mjs --out api-results.json
```

The API pass target is p95 at most 500 ms per page and at most twice the page-1 p95 on page 20. The seed is deterministic for job, execution, owner, action, and correlation identities; all times are relative to the seed clock. The originals of the report plans were captured with `auto_explain` (`log_nested_statements`, `log_analyze`, `log_buffers`, `log_min_duration = 0`).
