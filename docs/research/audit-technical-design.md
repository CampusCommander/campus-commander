# Audit technical design

Status: engineering design for the owner-confirmed record. No slice is built.

Source record: [Audit records and entity history](../workflows/audit.md), cited as `docs/workflows/audit.md:N`.
Job execution design: [job execution technical design](job-execution-technical-design.md), cited as "design section N".
Code citations hold at `f3a650a9`, and `mig/` names `deployment/postgres/migrations/`.
EST marks an estimate that no test measures.

## 1. Scope

This design adds the parts of Audit v0 that the job execution design leaves open (design section 11).
It decides the entity-to-job index, the run subject, soft delete, platform actions, the Audit reads, and the report job.
The record exclusions stay out: archive, hot window, rebuild, restore, tamper evidence, and outside changes (`docs/workflows/audit.md:154-162`).
The Schools audit read stays unchanged (`mig/013-school-definitions.sql:208-220`, `api/src/app/auth/schools.controller.ts:62-69`).
Greenfield applies (`AGENTS.md`): new migrations change tables, and development databases rebuild.

## 2. The entity-to-job index

### 2.1 Table `cc.entity_job_index`

| Column         | Type and rule                                                                       | Source                                                             |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `customer_id`  | `text NOT NULL`, references `cc.google_connection(customer_id)`                     | `mig/016-device-inventory.sql:35`                                  |
| `entity_type`  | `text NOT NULL`, one of `device`, `user`, `userCategory`                            | `docs/workflows/audit.md:87`, §2.2                                 |
| `entity_id`    | `text NOT NULL`, 1 to 200 characters                                                | `mig/016-device-inventory.sql:36`, `mig/019-user-inventory.sql:86` |
| `job_id`       | `uuid NOT NULL`, references `cc.jobs(job_id)`                                       | `docs/workflows/audit.md:23`                                       |
| `execution_id` | `uuid NOT NULL`, references `cc.job_executions(execution_id)`                       | design section 4.2                                                 |
| `batch`        | `integer NOT NULL`, 0 or more. The result batch `N` that holds the entity entry.    | design section 5.1                                                 |
| `outcome`      | `text NOT NULL`, `succeeded` or `failed`                                            | `worker/src/job-steps.ts:389-390`, `docs/workflows/audit.md:49`    |
| `recorded_at`  | `timestamptz NOT NULL DEFAULT clock_timestamp()`                                    | `mig/040-job-executions.sql:593`                                   |
| `actor_id`     | `uuid`, references `cc.application_principals(id)`. It copies the run subject (§3). | `docs/workflows/audit.md:89`                                       |

Primary key: `(execution_id, entity_type, entity_id)`.
One result entry exists per entity per execution (`worker/src/job-steps.ts:2998-3011`).
The `batch` column lets a detail read open one batch file instead of `results.json`, which reaches 512 MiB (`libs/application-contracts/src/lib/job-batch-files.ts:581`).
A failed item keeps its row with outcome `failed` (`docs/workflows/audit.md:88`).
Cancelled items arrive as failure entries, so they get outcome `failed` (design section 6.5).

### 2.2 Single write point per write job type

The write point is the `finalize` step of design section 7.1, for all six types.
`finalize` runs on the normal path and on the Kestra `errors` branch (design section 6.2).
It reads the result step of the type (`worker/src/job-steps.ts:2204`) in every batch (`worker/src/job-steps.ts:3032-3046`).
A failed run keeps recorded outcomes from the result, poll, or outcome step (`worker/src/job-steps.ts:3047-3069`).
So every targeted entity reaches the index with its final outcome, also after a failed batch.

| Type (prefix)               | Google write call                                                                                               | Result step that `finalize` reads                              | `entity_type`  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------- |
| `deviceUpdate` (UPD)        | `patchDevices`, `worker/src/device-job-types.ts:724`                                                            | `verifyApiData`, `worker/src/device-job-types.ts:659`          | `device`       |
| `deviceStatus` (STS)        | `changeDeviceStatus`, `worker/src/device-job-types.ts:792`                                                      | `verifyApiData`, `worker/src/device-job-types.ts:671`          | `device`       |
| `deviceCommand` (CMD)       | `issueDeviceCommands`, `worker/src/device-job-types.ts:382`                                                     | `pollCommands`, `worker/src/device-job-types.ts:687`           | `device`       |
| `deviceImportApply` (CHG)   | The update and status steps above (`worker/src/device-import-apply-steps.ts:6-18`)                              | `verifyApiData`, `worker/src/device-import-apply-steps.ts:876` | `device`       |
| `userSchemaChange` (CAT)    | `insertCategory`, `updateCategory`, `deleteCategory`, `worker/src/user-schema-job-types.ts:331`, `:339`, `:349` | `verifyApiData`, `worker/src/user-schema-job-types.ts:715`     | `userCategory` |
| `userAttributeUpdate` (UAT) | `writeValues`, `worker/src/user-attribute-job-types.ts:338`                                                     | `verifyApiData`, `worker/src/user-attribute-job-types.ts:820`  | `user`         |

The CAT result key is the Google schema ID (`mig/048-user-write-jobs.sql:202-203`).
A category is no user (`mig/048-user-write-jobs.sql:226`), so CAT rows take the type `userCategory`.
`cc.job_type_kinds` gets the column `audit_entity_type`, with the values of the table above.
Every other type holds null and writes no row: syncs, export, import validation, and reports (`docs/workflows/audit.md:103-105`, `:116-118`).

### 2.3 Writer, retry, and append-only

The definer function `cc.record_entity_jobs(p_customer text, p_execution uuid, p_rows jsonb) RETURNS integer` writes the rows.
It fences the customer, then reads the execution and its job type.
It refuses a type with a null `audit_entity_type` and an execution in a terminal status.
It takes `entity_type` from the type row and `actor_id` from the execution run subject, never from the worker.
It accepts at most 1,000 rows per call.
`finalize` sends the pages before it records the terminal status.

Conflict key: the primary key.
The insert runs `ON CONFLICT (execution_id, entity_type, entity_id) DO NOTHING`.
A Kestra retry of `finalize` (design section 6.5) sends the same pages again and adds no row.
A retry after the terminal status finds the fenced execution and sends no page (`mig/040-job-executions.sql:581-583`).

The trigger function `cc.refuse_audit_change()` raises on every call.
A row trigger `BEFORE UPDATE OR DELETE` and a statement trigger `BEFORE TRUNCATE` call it.
The runtime role holds no grant on the table.
It holds `EXECUTE` on the writer only, as `mig/059-entity-held.sql:28` revokes from `PUBLIC`.
Sources: `docs/workflows/audit.md:126-127` and `docs/portfolio/03-architecture.md:471`.

### 2.4 Indexes

| Index                                                                        | Read                                                     |
| ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| Primary key `(execution_id, entity_type, entity_id)`                         | The entities of one execution                            |
| `(job_id, entity_type, entity_id)`                                           | The entities of one job, across its executions           |
| `(customer_id, entity_type, entity_id, recorded_at DESC, execution_id DESC)` | The history of one entity, and the entity ID filter (§7) |
| `(customer_id, entity_type, recorded_at DESC, execution_id DESC)`            | The entity type filter (§7)                              |

## 3. The run subject on each execution

`cc.job_executions` gets `run_subject uuid` (references `cc.application_principals(id)`) and `begun_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
A check holds `trigger='schedule' OR run_subject IS NOT NULL`.
`begin` computes the subject already (`mig/065-run-action-permissions.sql:108-112`): the requester for `start`, the creator for `schedule`.
A system schedule leaves it null (`mig/065-run-action-permissions.sql:109`).
The Audit reads show a null subject as the system.

`begin` passes it to `cc.create_job_execution` through a new last parameter `p_run_subject uuid DEFAULT NULL`.
That function writes it in its insert (`mig/040-job-executions.sql:356-358`), called at `mig/065-run-action-permissions.sql:174`.
The refused-run insert writes it too (`mig/065-run-action-permissions.sql:185-188`).
A schedule delete changes no execution row, so the run keeps its subject (`docs/workflows/audit.md:183`).

## 4. Soft delete

### 4.1 Inventory and classes

The delete command of the card prints 69 lines: 68 in `mig/` and the mock string `worker/src/job-steps-mock-db.test.mjs:2684`.
Of these, 42 lines sit in a dropped table or in a replaced or dropped function.
The live part holds 26 statements on 20 tables.
Rule: record rows take a stamp, and short-lived operational rows stay exempt (`docs/workflows/audit.md:119-122`).
A replaced child row keeps its replace when a receipt holds the actor, the time, and both copies (`docs/workflows/audit.md:121`).

| Table                                                                                                | Live delete                                                                                         | Class                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `cc.access_roles`                                                                                    | `mig/039-ou-scoped-access.sql:1130`                                                                 | Record, stamp                                                                                                               |
| `cc.org_unit_collections`                                                                            | `mig/039-ou-scoped-access.sql:1279`                                                                 | Record, stamp                                                                                                               |
| `cc.access_assignments`                                                                              | `mig/039-ou-scoped-access.sql:1357`                                                                 | Record, stamp                                                                                                               |
| `cc.jobs`                                                                                            | `mig/046-export-jobs.sql:342`                                                                       | Record, stamp                                                                                                               |
| `cc.job_schedules`                                                                                   | `mig/050-job-schedule-runs.sql:367`                                                                 | Record, stamp                                                                                                               |
| `cc.google_credentials`                                                                              | `mig/011-google-credential-lifecycle.sql:188`                                                       | Record, stamp, secret destroyed (§4.4)                                                                                      |
| `cc.org_units`                                                                                       | `mig/049-sync-cleanup.sql:286`                                                                      | Record entity, `removed_at` (`docs/workflows/audit.md:120`)                                                                 |
| `cc.user_attribute_categories`                                                                       | `mig/021-user-api.sql:206`, `mig/026-user-category-jobs.sql:167`, `mig/048-user-write-jobs.sql:202` | Record entity, `removed_at` (`docs/workflows/audit.md:120`)                                                                 |
| `cc.application_grants`                                                                              | `mig/014-school-grants.sql:73`                                                                      | Changed: receipt is the record. `previous_grants` and `grants` (`mig/005-platform-access.sql:10-11`).                       |
| `cc.access_role_actions`                                                                             | `mig/039-ou-scoped-access.sql:1086`                                                                 | Changed: receipt is the record. `previous` and `next` (`mig/039-ou-scoped-access.sql:109-110`) hold `permissions` (`:909`). |
| `cc.org_unit_collection_entries`                                                                     | `mig/039-ou-scoped-access.sql:1234`                                                                 | Changed: receipt is the record. The same receipt holds `entries` (`mig/039-ou-scoped-access.sql:921`).                      |
| `cc.google_credential_candidates`, `cc.google_access_tokens`, `cc.google_health_checks`              | `mig/007-google-connection.sql:152`, `mig/011-google-credential-lifecycle.sql:182`, `:183`          | Exempt: staging row, tokens, health results                                                                                 |
| `cc.job_publications`, `cc.access_scope_paths`                                                       | `mig/017-jobs.sql:204`, `mig/039-ou-scoped-access.sql:296`                                          | Exempt: outbox, derived scope                                                                                               |
| `cc.job_detail_items`, `cc.job_detail_loads`, `cc.job_execution_detail_loads`, `cc.job_detail_reads` | `mig/036-job-detail.sql:62`, `mig/047-job-execution-detail.sql:43-44`, `:115`, `:164-167`           | Exempt: read cache and loads                                                                                                |

Totals: the 8 record tables hold 10 live statements.
The 3 receipt tables hold 3 statements and keep their replace.
The 9 exempt tables hold 13 statements.

The receipts commit in the same transaction as the replace (`mig/014-school-grants.sql:78-81`, `mig/039-ou-scoped-access.sql:1097-1098`, `:1248-1249`).
A stamp on a grant needs a filter in each grant check, and 32 live functions read `cc.application_grants`.
The receipt class keeps those checks unchanged.

`cc.import_plans` loses rows through the cascade of `mig/058-import-apply-jobs.sql:41` when `cc.abandon_job` runs.
It joins the record class.

### 4.2 Record tables: columns, keys, and reads

Each record table gets `deleted_at timestamptz` and `deleted_by uuid` (references `cc.application_principals(id)`).
A check holds `(deleted_at IS NULL) = (deleted_by IS NULL)`.
The writer stamps both instead of its delete.
The two entity tables get `removed_at timestamptz` only, as `mig/016-device-inventory.sql:55` and `:601-603` do.

| Table                          | Unique keys after the change                                                                                                                                                                      | Reads that skip stamped rows                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cc.access_roles`              | `access_roles_name_key` gets `WHERE deleted_at IS NULL` (`mig/039-ou-scoped-access.sql:43`). The built-in key stays: a built-in role is never deleted (`mig/039-ou-scoped-access.sql:1116-1119`). | `mig/039-ou-scoped-access.sql:157`, `:1024-1031`, `:1054`, `:1079-1080`, `:1114`, `:1300`. `api/src/app/access/access.service.ts:87`, `:104`, `:111`, `:150`, `:156`.                                                                                                                                                                                                                          |
| `cc.org_unit_collections`      | `org_unit_collections_name` gets `WHERE deleted_at IS NULL` (`mig/039-ou-scoped-access.sql:68`).                                                                                                  | `mig/039-ou-scoped-access.sql:1158-1167`, `:1193`, `:1210-1212`, `:1266`, `:1303`. `mig/049-sync-cleanup.sql:290-292`. `api/src/app/access/access-collection-list.ts:17`, `:41`, `:108`, `:115`. `api/src/app/access/access.service.ts:88`, `:139`, `:151`.                                                                                                                                    |
| `cc.access_assignments`        | The `NULLS NOT DISTINCT` key becomes a unique index with `WHERE deleted_at IS NULL` (`mig/039-ou-scoped-access.sql:88`).                                                                          | `mig/039-ou-scoped-access.sql:240`, `:252`, `:276`, `:299`, `:1091`, `:1125`, `:1242`, `:1274`, `:1321-1326`, `:1353`. `mig/049-sync-cleanup.sql:300`. `api/src/app/access/access.service.ts:86`, `:102`, `:148`. `api/src/app/access/access-collection-list.ts:14`.                                                                                                                           |
| `cc.jobs`                      | `display_id` stays unique: numbers come from sequences and never repeat (`mig/017-jobs.sql:17`).                                                                                                  | The `cc.jobs` rule below.                                                                                                                                                                                                                                                                                                                                                                      |
| `cc.job_schedules`             | `job_id UNIQUE` becomes a unique index with `WHERE deleted_at IS NULL` (`mig/040-job-executions.sql:145`).                                                                                        | `mig/040-job-executions.sql:333`. `mig/065-run-action-permissions.sql:85`, `:278`. `mig/046-job-schedules.sql:226`. `mig/050-job-schedule-runs.sql:41`, `:249`, `:346`. `mig/057-job-schedule-reads.sql:104`. `api/src/app/jobs/job-schedule-reads.ts:263`, `:289`, `:316`, `:359`. `api/src/app/jobs/jobs.ts:1519`. System schedules take no stamp (`mig/050-job-schedule-runs.sql:356-359`). |
| `cc.import_plans`              | The primary key `job_id` stays. A stamped plan reads as open, and the next cancel or execute revives the row, as `mig/016-device-inventory.sql:597` revives a device.                             | `mig/058-import-apply-jobs.sql:51-151`, `:157-261`, `:265-310`. `mig/053-import-validation-jobs.sql:286-393`.                                                                                                                                                                                                                                                                                  |
| `cc.google_credentials`        | `generation` and `(id, generation, customer_id)` stay unique: each generation grows by one (`mig/011-google-credential-lifecycle.sql:175`).                                                       | None: reads join through `cc.google_connection.credential_id` (`mig/011-google-credential-lifecycle.sql:166`), and the stamp hits only the replaced row (`mig/011-google-credential-lifecycle.sql:186-188`).                                                                                                                                                                                   |
| `cc.org_units`                 | The deferrable path key becomes a deferrable exclusion constraint on `(customer_id, org_unit_path)` with `WHERE removed_at IS NULL`. The swap stays deferred (`mig/049-sync-cleanup.sql:277`).    | `mig/039-ou-scoped-access.sql:273`, `:319`, `:325`, `:971`, `:1174`, `:1230`. `mig/049-sync-cleanup.sql:270-274`, `:290-292`. `mig/052-directory-sync-jobs.sql:143`, `:215`, `:219`. `api/src/app/access/access-units.ts:14`. `api/src/app/access/access.service.ts:128`, `:134`. `api/src/app/jobs/directory-sync.ts:210`.                                                                    |
| `cc.user_attribute_categories` | `user_attribute_categories_name` gets `WHERE removed_at IS NULL` (`mig/019-user-inventory.sql:95`).                                                                                               | `mig/039-ou-scoped-access.sql:1856`. `mig/055-user-schema-sync-jobs.sql:37`, `:106`, `:198`. `mig/051-user-value-jobs.sql:247`.                                                                                                                                                                                                                                                                |

The `cc.jobs` rule: `cc.abandon_job` stamps only a job without an execution (`mig/046-export-jobs.sql:338-341`).
A read that reaches the job through an execution row needs no filter.
`begin` refuses a stamped job, so no execution starts on it (`mig/065-run-action-permissions.sql:54`).
These reads locate or list jobs without an execution and add `deleted_at IS NULL`:

- SQL: `mig/065-run-action-permissions.sql:76-78` (supersede check), `mig/040-job-executions.sql:317`, `mig/046-export-jobs.sql:243`, `mig/046-export-jobs.sql:299`, `mig/046-export-jobs.sql:334`, `mig/050-job-schedule-runs.sql:244`, `mig/050-job-schedule-runs.sql:341`, `mig/057-job-schedule-reads.sql:99`.
- SQL functions: `mig/046-job-schedules.sql:212-230`, `mig/065-run-action-permissions.sql:200-303`, `mig/050-job-schedule-runs.sql:462-471`, `mig/054-device-preview-files.sql:49-144`, `mig/054-device-preview-files.sql:150-199`, `mig/055-user-schema-sync-jobs.sql:129-214`, `mig/048-user-write-jobs.sql:325-349`, `mig/051-user-value-jobs.sql:155-260`, `mig/051-user-value-jobs.sql:266-295`, `mig/051-system-schedule-start.sql:6-252`, `mig/043-sync-by-id-jobs.sql:222-230`, `mig/052-directory-sync-jobs.sql:46-128`.
- API: `api/src/app/jobs/jobs.ts:1503`, `:1515`, `:1560`, `:1683`, `:1714`, `:1771`, `:1802`, `:2378`.
  `api/src/app/jobs/job-detail-reads.ts:86`, `:95`, `:105`, `:114`, `:127`, `:137`, `:149`.
- API: `api/src/app/jobs/job-schedule-confirm.ts:110`, `:128`.
  `api/src/app/jobs/job-schedules.ts:346`.
  `api/src/app/jobs/job-schedule-reads.ts:315`.
  `api/src/app/jobs/job-execution-item-reads.ts:560`.
- API: `api/src/app/devices/devices.service.ts:707`.
  `api/src/app/devices/device-exports.ts:394`.
  `api/src/app/devices/device-imports.ts:218`.
  `api/src/app/users/users.service.ts:656`, `:700`, `:1954`, `:1989`.

The write-once trigger of `cc.jobs` admits the one stamp (`mig/040-job-executions.sql:41-42`).
`cc.abandon_job` of a CHG job also stamps its plan row, which keeps Ruling 9 of `mig/058-import-apply-jobs.sql:37-39`.
Entity removals revive on return: each upsert clears `removed_at`.

### 4.3 Replace patterns

| Replace                                                                              | Soft-delete form                                                                                       |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Grants, `mig/014-school-grants.sql:73-75`                                            | Unchanged. The receipt row is the record (§4.1).                                                       |
| Role actions, `mig/039-ou-scoped-access.sql:1086-1088`                               | Unchanged. The receipt row is the record (§4.1).                                                       |
| Collection entries, `mig/039-ou-scoped-access.sql:1222-1237`                         | Unchanged. The receipt row is the record (§4.1).                                                       |
| Categories, `mig/021-user-api.sql:206-211`, `mig/026-user-category-jobs.sql:167-172` | Upsert the listing with `removed_at=NULL`. Stamp `removed_at` on each live row that the listing omits. |
| OrgUnits, `mig/049-sync-cleanup.sql:279-287`                                         | Upsert with `removed_at=NULL`. Stamp `removed_at` on each live unit that the listing omits.            |

### 4.4 Credentials

`cc.advance_google_credential` stamps `deleted_at` and `deleted_by=p_actor` on the replaced row (`mig/011-google-credential-lifecycle.sql:188`).
The same update sets `envelope` to null, so the secret material leaves (`docs/workflows/audit.md:123-125`).
A check `(deleted_at IS NULL) = (envelope IS NOT NULL)` replaces `NOT NULL` on `envelope` (`mig/007-google-connection.sql:90`).
Precedent: an expired candidate sets its envelope to null (`mig/011-google-credential-lifecycle.sql:189`).

### 4.5 Cascades

The cascade command prints 40 lines.
Of these, 21 sit in dropped tables, and `mig/040-job-executions.sql:46` is a comment.
18 cascades are live.
Each parent is a record table that never loses a row after §4.2.
All 18 change to `NO ACTION`.
A stray parent delete then fails instead of a silent loss of child rows.

- Record children: `mig/039-ou-scoped-access.sql:55`, `:73`, `:98`.
  `mig/040-job-executions.sql:49`, `:83`, `:115`, `:117`, `:145`.
- Record children: `mig/046-full-sync-jobs.sql:522`.
  `mig/046-job-schedules.sql:134`.
  `mig/052-directory-sync-jobs.sql:149`.
  `mig/053-import-validation-jobs.sql:229`.
  `mig/055-user-schema-sync-jobs.sql:45`.
  `mig/058-import-apply-jobs.sql:41`.
- Exempt children of `cc.jobs`: `mig/017-jobs.sql:99`, `mig/036-job-detail.sql:72`, `mig/036-job-detail.sql:83`, `mig/047-job-execution-detail.sql:6`.
  Their own writers delete them (`mig/017-jobs.sql:204`, `mig/047-job-execution-detail.sql:149-172`).

### 4.6 Runtime grants

`deployment/postgres/index.mjs:227` grants `DELETE` on `cc.artifacts` and `cc.bootstrap_access`.
`cc.bootstrap_access`: no code deletes a row, and a revocation stamps `revoked_at` (`deployment/operations/restore-access.mjs:11`).
Revoke `DELETE`.
`cc.artifacts`: `DELETE` stays.
The storage library removes an artifact row after its file (`deployment/storage/index.mjs:244`).
Job files have no artifact row (design section 4.6), so the table holds no record row.

Card groups: four conversion cards with one migration each (§11, cards 6 to 9).

## 5. Platform actions

| Action            | Event                                                                | Writer (same transaction)                                                                       |
| ----------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Schedule create   | `job-schedule-changed`, detail `created`                             | `cc.create_job_schedule` (`mig/065-run-action-permissions.sql:200-303`)                         |
| Schedule change   | `job-schedule-changed`, detail `changed`                             | `cc.change_job_schedule` (`mig/050-job-schedule-runs.sql:231-284`)                              |
| Pause and resume  | `job-schedule-changed`, detail `paused` or `resumed`                 | `cc.set_job_schedule_enabled` (`mig/057-job-schedule-reads.sql:90-131`)                         |
| Refused-run pause | `job-schedule-changed`, detail `paused:permission-changed`, no actor | `cc.begin_job_execution` (`mig/065-run-action-permissions.sql:178-180`)                         |
| Schedule delete   | `job-schedule-changed`, detail `deleted`                             | `cc.delete_job_schedule` (`mig/050-job-schedule-runs.sql:332-372`)                              |
| Job settings save | `job-settings-changed`, detail `revision:N`                          | `cc.save_job_settings` (`mig/035-job-settings.sql:76-105`)                                      |
| Job cancel        | `job-cancel-requested`, detail `execution:N`                         | `cc.request_job_execution_cancel` (`mig/046-export-jobs.sql:234-284`), outcome `requested` only |

One event per subject with a detail line follows `role-changed` (`mig/039-ou-scoped-access.sql:1097-1098`).
`job-cancel-requested` exists already (`mig/046-job-schedules.sql:38`).
The two new names join the event check (`mig/046-job-schedules.sql:28-41`).
Schedule and cancel events name the job in `target_id`.
The settings event names the request, as `mig/046-job-schedules.sql:117-120` does.
`resource_scope` holds the district of the customer, as `mig/011-google-credential-lifecycle.sql:192-194` does.

The definer function `cc.record_security_event(p_id, p_actor, p_event, p_correlation, p_detail)` replaces the direct insert.
`DatabaseService.audit` calls it, so its callers stay unchanged (`api/src/app/database/database.service.ts:126-129`).
The diagnostic transaction fixture calls it too (`api/src/app/diagnostics/diagnostics.service.ts:118-121`).

The runtime role loses `INSERT` on `cc.security_events` (`deployment/postgres/index.mjs:232`).
`SELECT` stays for the fixture read-back (`api/src/app/diagnostics/diagnostics.service.ts:122-134`).
`cc.refuse_audit_change()` (§2.3) guards `cc.security_events` with the same two triggers.
No live code updates or deletes an event.
`securityEventSchema` lacks 8 names of the SQL check (`libs/application-contracts/src/lib/application-contracts.ts:18-55`).
It takes every SQL name.

The read of platform actions is `GET /api/audit/records` with `source=actions` (§7).
Filters: date range, actor (job owner), and action type.
Page size 50, at most 100 (`api/src/app/jobs/jobs.ts:1554`), sorted by `occurred_at DESC, id DESC`.
The gate is `cc.audit_reader` (§6).
New indexes: `(occurred_at DESC, id DESC)`, `(event, occurred_at DESC, id DESC)`, and `(actor_id, occurred_at DESC, id DESC)`.

## 6. The Audit permission

Card 1 of §11 adds `audit:read` at platform scope only.
The `platform-administrator` preset holds it (`libs/application-contracts/src/lib/authorization.ts:128`).
Card 1 widens job visibility at `cc.job_visible` (`mig/017-jobs.sql:120-133`), `jobReadable` (`api/src/app/jobs/jobs.ts:2397-2406`), and the stream checks.
Card 1 adds `cc.audit_reader(p_actor, p_version)`.
It raises `42501` without the grant.

Later cards add two gates only: the records read function and the report start both call `cc.audit_reader` first.
Every Audit read ignores OrgUnit coverage (`docs/workflows/audit.md:43`).

## 7. The Audit records read

One route: `GET /api/audit/records`.
Its consumers are the two UI cards of §11.
The definer function `cc.read_audit_records(p_actor, p_version, p_filters jsonb, p_cursor jsonb, p_limit integer)` serves it.
A job row is one execution: display ID, type, number, trigger, owner, `begun_at`, status, and counts (design section 4.2).
An action row is one event: time, event, actor, target, detail, and correlation (`mig/002-application-auth.sql:15-28`).

| Filter       | Rule                                                                                         | Source                            |
| ------------ | -------------------------------------------------------------------------------------------- | --------------------------------- |
| `source`     | `all`, `jobs`, or `actions`                                                                  | `docs/workflows/audit.md:19`      |
| `entityType` | Jobs with an index row of that type. Actions drop out.                                       | `docs/workflows/audit.md:19`      |
| `entityId`   | Needs `entityType`. Jobs with an index row of that entity. Each row adds the entity outcome. | `docs/workflows/audit.md:180`     |
| `from`, `to` | `begun_at` of a job row, `occurred_at` of an action row                                      | `docs/workflows/audit.md:19`      |
| `owner`      | `run_subject` of a job row (§3), `actor_id` of an action row                                 | `docs/workflows/audit.md:130-131` |
| `actionType` | One event name of the SQL check. Job rows drop out.                                          | `docs/workflows/audit.md:130`     |

Sort: newest first by `(at DESC, kind DESC, id DESC)`.
`at` is `begun_at` or `occurred_at`, and `id` is the execution or event ID.
The cursor carries the last `(at, kind, id)`.
Each source reads its rows below the cursor, and the merge keeps the first page.
New rows above the cursor never shift a later page, so the cursor stays stable.

Executions get `(begun_at DESC, execution_id DESC)` and `(run_subject, begun_at DESC, execution_id DESC)`.
The history section reads the same route with `source=jobs`, `entityType`, and `entityId` (`docs/workflows/audit.md:181`).

## 8. The change-details report job

Two job types, `deviceChangeReport` and `userChangeReport`, follow design section 6.2 (`docs/workflows/audit.md:128-129`).
Two types exist because a type row holds one entity type, `device` or `user` (`mig/042-job-start-cancel.sql:25`).
Both share the prefix `RPT` and one number sequence.
The prefix joins `mig/027-user-attribute-values.sql:24` and `libs/application-contracts/src/lib/job-identifiers.ts:14`.

Start permission: `audit:read` in `start_permissions`, checked at create and again at `begin` (`mig/065-run-action-permissions.sql:152-157`).
Start route: `POST /api/audit/reports` with `entityType` and `entityId`, behind `cc.audit_reader`.
The API freezes the index rows of the entity in jobConfig `data` (design section 5.3).

| Step                | Work                                                                                                                           | Source                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `begin`             | Creates the execution and revalidates `audit:read`.                                                                            | design section 6.2                                    |
| `split`             | Writes batch files of index rows.                                                                                              | design section 7.1                                    |
| `readEntityChanges` | New, per batch. For each row it reads the before values of the listed jobConfig and the entity entry of the listed batch file. | `api/src/app/devices/device-write-confirm.ts:563-585` |
| `aggregateDataset`  | Joins the batch results into `report.json`.                                                                                    | design section 7.2 row `deviceExport`                 |
| `finalize`          | Writes `results.json` and the status. A report type writes no index row (§2.2).                                                | design section 7.1                                    |

Layout under design section 5.1: `{jobId}/{executionId}/report.json`.
`parseJobFilePath` accepts it as a third three-segment form beside `results.json` and `export.csv` (`libs/job-files/src/lib/job-files.ts:268-276`).
`JOB_STEP_NAMES` gains `readEntityChanges` (`libs/job-files/src/lib/job-files.ts:42-59`).
Each report row holds one job: display ID, type, run subject, time, outcome, before values, and after values (`docs/workflows/audit.md:182`).
The file downloads on the export link pattern (design section 5.7, `mig/046-export-jobs.sql:290-320`).

## 9. Volume

| Table                 | Assumption                                                                                                      | Rows per year           | Size per year      |
| --------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------ |
| `cc.entity_job_index` | 1,000 to 10,000 write-job items per week. Write jobs only (`docs/workflows/audit.md:171`).                      | 52,000 to 520,000 (EST) | 21 to 208 MB (EST) |
| `cc.entity_job_index` | Add a weekly scheduled update of all 7,000 devices (`docs/research/shared-entity-kit-technical-design.md:326`). | Plus 364,000 (EST)      | Plus 146 MB (EST)  |
| `cc.security_events`  | 50 platform users, 2 sessions per working day, 250 working days. 3 rows per session.                            | 75,000 (EST)            | 38 MB (EST)        |

Row cost: 0.4 KB per index row and 0.5 KB per event, heap plus indexes (EST).
A session writes `login-started`, `login-succeeded`, and `logout` (`api/src/app/auth/auth.service.ts:172`, `:249`, `:496`).
Both tables stay unpartitioned in v0.
Every row stays (`docs/workflows/audit.md:136-137`).

## 10. Open items

1. Drafted strings for owner review: the prefix `RPT`, and the events `job-schedule-changed` and `job-settings-changed`.
2. The report link and the history section wait on mockup approval (`docs/workflows/audit.md:145-149`).
3. The entity type name `userCategory` of the CAT rows (§2.2) has no owner source.
4. Job rows are executions, so a job shows no Audit row before its `begin`.
5. The record names one report job type.
   The design uses two types with one prefix, because a type row holds one entity type (§8).

## 11. Card plan

Rule: one surface per backend card, either a migration with its contracts, the routes, or the worker.
Every migration card collides on `deployment/postgres/index.mjs`, `deployment/postgres/postgres.test.mjs`, and `deployment/postgres/user-inventory.integration.mjs`.
Migration cards run in number order.
Lanes: `M` migrations, `W` worker, `R` routes, and `U` client.
Each card that changes database or server code runs `deployment:postgres-integration` once before its hand-off.

| #   | Title                               | Profile    | Scope                                                                                                   | Migration | Acceptance (observable)                                                                                                                             | After          | Lane               |
| --- | ----------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------ |
| 1   | Audit permission                    | `backend`  | As drafted: `audit:read`, `cc.audit_reader`, job visibility.                                            | `066`     | As drafted. `deployment:postgres-integration` passes once.                                                                                          | none           | M                  |
| 2   | Run subject                         | `backend`  | §3: columns, check, `begin` and `cc.create_job_execution` bodies, execution indexes.                    | `067`     | A schedule run holds its creator. A system run holds null. A schedule delete keeps it. `deployment:postgres-integration` passes once.               | 1              | M                  |
| 3   | Platform action writes              | `backend`  | §5: events, `cc.record_security_event`, triggers, grants, `audit()` and fixture callers, contract enum. | `068`     | Each action of §5 writes its event. An event update raises. The runtime role cannot insert. `deployment:postgres-integration` passes once.          | 2              | M                  |
| 4   | Index table                         | `backend`  | §2.1, §2.3, §2.4: table, writer, triggers, `audit_entity_type`.                                         | `069`     | A repeated page adds no row. The writer refuses a sync type. A delete raises. `deployment:postgres-integration` passes once.                        | 3              | M                  |
| 5   | Index writer in `finalize`          | `backend`  | Worker pages of §2.2 for the six types.                                                                 | none      | A 3-device UPD with 1 failure writes 3 rows. A retried `finalize` adds none. `deployment:postgres-integration` passes once.                         | 4              | W, parallel to 6-9 |
| 6   | Soft delete: access definitions     | `backend`  | Roles, collections, assignments of §4.2, cascades `039`.                                                | `070`     | A role removal keeps the row with who and when. Each listed read skips it. `deployment:postgres-integration` passes once.                           | 4              | M                  |
| 7   | Soft delete: jobs and schedules     | `backend`  | `cc.jobs`, `cc.job_schedules`, `cc.import_plans` of §4.2, cascades of `040` to `058`.                   | `071`     | An abandoned job reads as missing. A deleted schedule keeps its row. `deployment:postgres-integration` passes once.                                 | 6              | M                  |
| 8   | Soft delete: entities               | `backend`  | OrgUnits and categories of §4.2 and §4.3.                                                               | `072`     | A unit missing from a listing keeps its row with `removed_at`. A path swap succeeds. `deployment:postgres-integration` passes once.                 | 7              | M                  |
| 9   | Soft delete: credentials and grants | `backend`  | §4.4 and §4.6.                                                                                          | `073`     | A replaced credential holds no envelope. The runtime role cannot delete a `cc.bootstrap_access` row. `deployment:postgres-integration` passes once. | 8              | M                  |
| 10  | Audit records read                  | `backend`  | §7 read function and contracts.                                                                         | `074`     | Each filter narrows the rows. A caller without `audit:read` gets `42501`. `deployment:postgres-integration` passes once.                            | 9              | M                  |
| 11  | Audit records route                 | `backend`  | `GET /api/audit/records` in a new audit module of the API.                                              | none      | The route answers 403 without the grant. A page cursor returns no duplicate. `deployment:postgres-integration` passes once.                         | 10             | R, parallel to 12  |
| 12  | Report job types                    | `backend`  | §8 type rows, prefix, check, contract regex.                                                            | `075`     | A report job gets an `RPT` display ID. A start without `audit:read` fails. `deployment:postgres-integration` passes once.                           | 10             | M                  |
| 13  | Report job worker                   | `backend`  | §8 steps, `report.json`, `parseJobFilePath`, `JOB_STEP_NAMES`.                                          | none      | The file holds before and after values per job. A retried step writes no second file. `deployment:postgres-integration` passes once.                | 5, 12          | W                  |
| 14  | Report start and download routes    | `backend`  | `POST /api/audit/reports` and the report link.                                                          | none      | The route starts a report job that shows on the Jobs page. `deployment:postgres-integration` passes once.                                           | 11, 13         | R                  |
| 15  | Audit list                          | `frontend` | Settings page of UI-11, built from its mockup. The client job gate admits `audit:read`.                 | none      | Waits on mockup approval. The filters of `docs/workflows/audit.md:185` narrow the list.                                                             | 11, mockup     | U                  |
| 16  | Entity history section              | `frontend` | Device and user history section with the report button, built from its mockup.                          | none      | Waits on mockup approval. The section lists the job, and its link opens the job page.                                                               | 14, 15, mockup | U                  |
| 17  | Audit rehearsal                     | `qa`       | Completion steps 1 to 7 on the mock (`docs/workflows/audit.md:177-185`).                                | none      | Each step passes with recorded evidence.                                                                                                            | 1-16           | last               |

Collisions beyond the registry files:

- Cards 2, 3, and 7 replace `cc.begin_job_execution`.
  Cards 3 and 7 replace the four schedule writers and `cc.request_job_execution_cancel`.
  Cards 2 and 7 replace `cc.create_job_execution`.
  Each card starts from the body of the card before it.
- Cards 1 and 3 add tests to `deployment/postgres/job-schedules.integration.mjs`.
- Cards 5 and 13 change `worker/src/job-steps.ts`.
  Card 13 follows card 5.
- Cards 11 and 14 change the new audit module of the API and `api/project.json`.
  Card 14 follows card 11.
- Cards 3, 10, and 12 change `libs/application-contracts`.
  They change different files and share one export barrel.
- Cards 15 and 16 share the client read of `GET /api/audit/records`.
  Card 16 follows card 15.
