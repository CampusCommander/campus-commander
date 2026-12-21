# Audit read performance check

This folder seeds two years at the HIGH volume of `docs/research/audit-technical-design.md` section 9 and measures `cc.read_audit_records`.

## Files

- `seed.sql` seeds one customer with 7,000 devices, 30,000 users, 20 job owners, 1 auditor, 7,840 jobs and executions, 1,040,000 `cc.entity_job_index` rows, and 150,000 `cc.security_events` rows. It uses plain INSERT only and leaves every append-only trigger enabled.
- `seed.mjs` runs `seed.sql` as the migration role and asserts the counts.
- `measure.mjs` times `cc.read_audit_records` as the application role on page 1 and page 20, or page 10 for history reads.
- `measure-api.mjs` signs in to an `api-e2e` review stack with Chromium and times five cases through `GET /api/audit/records`. Before the cases, it runs an immediate-body and a 650 ms delayed-body control through the same timer and fails if the timer stops before the JSON body decodes.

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

To measure through the API, start the mock review stack, seed its database through the container, then time the same five cases in Chromium:

```sh
npm exec -- nx run api-e2e:client-review-mock --skip-nx-cache
docker ps --format '{{.Names}}' | grep cc-phase2-db
docker exec -i <db-container> psql -U cc-migrator -d cc-app -v ON_ERROR_STOP=1 < deployment/postgres/perf/audit/seed.sql
AUDIT_PERF_API_URL='https://127.0.0.1:<port>' node deployment/postgres/perf/audit/measure-api.mjs --out api-results.json
```

The API pass target is p95 at most 500 ms per page and at most twice the page-1 p95 on page 20. The seed is deterministic for job, execution, owner, action, and correlation identities; all times are relative to the seed clock. The originals of the report plans were captured with `auto_explain` (`log_nested_statements`, `log_analyze`, `log_buffers`, `log_min_duration = 0`).
