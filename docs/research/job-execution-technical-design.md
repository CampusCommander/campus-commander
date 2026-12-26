# Job execution technical design

Status: on 2026-12-11 the owner approved this specification. Owner: "That is correct go ahead".
He approved it with the reading of answer 4 in [section 2.5](#25-approval-2026-12-11).
Slices 1 to 13 of [section 14](#14-delivery-slices) are merged. On 2026-12-19 the owner signed off the redesign as built. Owner, in the main chat: "1) A 2) A".

Code citations hold at `origin/main` `04028dc`.
`mig/` means `deployment/postgres/migrations/`. `kestra/` means `deployment/kestra/`.
Every other citation names the full repository path.

## 1. Purpose and sources

This design specifies the adjustments of the concept in section 2.1.

| Source                                       | Where                                                                | Short name in this document          |
| -------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------ |
| Concept rules 1 to 13                        | Section 2.1, items 1) to 13)                                         | R1 to R13                            |
| Entity-update flow and the two JSON examples | Section 2.1                                                          | Flow, Example                        |
| Same-pattern rule                            | Section 2.2                                                          | Pattern rule                         |
| Decisions A to F                             | Section 2.3                                                          | A to F                               |
| Answers to the specification questions       | Section 2.4                                                          | Answer 1 to Answer 8                 |
| Approval and the reading of answer 4         | Section 2.5                                                          | Approval                             |
| Per-row rule (J18)                           | `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:568` | Per-row rule                         |
| Fan-out rules J1 to J18                      | `docs/research/job-fan-out-fan-in-direction.md:152-169`              | J1 to J18                            |
| Greenfield direction                         | `AGENTS.md`, "Current development model"                             | Greenfield                           |
| Engineering rulings of 2026-12-11            | Section 12                                                           | Ruling Q1, Q6, Q8 to Q11, Q14 to Q16 |

The owner's binding sentences that frame every choice:

<!-- prettier-ignore -->
> All jobs not matter the type HAS to follow the same job execution pattern.  All data is passed via files. All files are kept. Only job metadata and their execution state/status is kept in prostgress.

<!-- prettier-ignore -->
> I just dont want per row job details in postgress that will blow up fast.

<!-- prettier-ignore -->
> B)  Clarifications Kestra is just orchestration no Business logic is in kestra.  No job orchestration is to be mixed with business logic.

Each technical choice below names its source in brackets, for example [R7] or [E].
Section 12 holds each specification question and its resolution. Section 13 holds the open items.
Greenfield applies: the new model replaces the old objects. No data migration and no compatibility layer exist.

## 2. Owner sources

### 2.1 Job concept, 2026-12-11

The owner called this text the concept, not the specification.

<!-- prettier-ignore -->
> Before we move on to audit we need to get Jobs squared away.
> 1) Any sync TO google and any sync FROM google shall be a job.
> 2) All jobs run via a kestra workflow.
> 3) Jobs can be one-off exactions and will have only one recorded execution
> 4) Jobs can be scheduled and can have many executions
> 5) Jobs pass all data via files.
> 6) Files are stored in a known location under {jobId} and {jobId}/{executionId}
> 7) Jobs initial data is stored in a file called jobConfig.json
>    This file holds all the metadata AND data needed to run a job. its in under the {jobId} folder
> 8) When a job is created its metadata is recorded in postgress
> 9) When a job is executed the status is recoded in posrgress.
> 10) These are to be kept indefinitely
> 11) Job metadata is all the data needed by the ketra workflow to execute.
> 12) Job data is all the data needed by google. this data in the config can be in any shape that is convenient to record. A job step will transform the data
>     into the shape google needs.
> 13) the final job status will be a single file in the {jobId}/{executionId} folder results.json.
>
> The general flow of a entity update job
>
> Client Selects entities in grid ->
> Selected items recorded on server side ->
> Client selects an action to run on selected devices ->
> Server Side selects the appropriate kesta workflow to run from the selected action ->
> Server Side A job is created ->
> Server Side fetch entities from postgress from server side selection ->
> the jobConfig.json is created from job metadata and entityData and put in {jobId} folder ->
> job is executed ->
> execution status is recorded in postgress under the executionId ->
> kestra step 1 reads the data from config and creates batches files in {jobId}/{executionId}/{stepName}/batch[0-...].json ->
> kestra step 2 (ran in parallel per batch):
>        reads my assigned batch, transforms the batch request into the appropriate API request, executes the API request,
>        records the status in {jobId}/{executionId}/{stepName}/batchResults[0-...].json
> kestra step 3 aggregates the all the batchResults into {jobId}/{executionId}/results.json,
>               updates entites records in postgress/redis with successful results,
>               records status of execution in postgress,(end time, execution status, success count, failure count, folder path, etc)
>
> an example jobConfig would be like:
> {
>    type:"deviceUpdate"
>    createdBy: userId
>    createdOn: dateTime
>    options: {
>       location: "PS101 - Room 12"
>    }
>    data: {
>      devices:[ { 12345:{ location: "Room 11" } }, { 41245:{ location: "Room 9" } }, { 62335:{ location: "Room 04" } } ]
>    }
> }
>
> the results.json would be like:
> {
>  success:[
>      { 12345:{ location: "PS101 - Room 12" },
>      { 41245:{ location: "PS101 - Room 12" } },
>         ],
>  failure: [
>      { 62335: error:"device not found"  }
>   ]
> }
>
> All the above is the CONCEPT of what it should be like. That is not the SPECIFICATION. I want to make sure we are following the
> CONCEPT of how jobs work.  If not we need to adjust. We can work on the specific SPECIFICATION on what we need to adjust.

### 2.2 Same-pattern rule, 2026-12-11

<!-- prettier-ignore -->
> All jobs not matter the type HAS to follow the same job execution pattern.  All data is passed via files. All files are kept. Only job metadata and their execution state/status is kept in prostgress.

### 2.3 Decisions A to F, 2026-12-11

| Letter | The question, in summary                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------ |
| A      | Previews store nothing. The API writes `jobConfig.json` at confirm.                                          |
| B      | Batching, parallel runs, retries, and gathering move into Kestra steps. The API polling job service retires. |
| C      | Scheduling now or later.                                                                                     |
| D      | The Google read of the edit preview.                                                                         |
| E      | Grid updates per batch.                                                                                      |
| F      | Exports under `{jobId}/{executionId}`, kept.                                                                 |

<!-- prettier-ignore -->
> A) Yes
> B)  Clarifications Kestra is just orchestration no Business logic is in kestra.  No job orchestration is to be mixed with business logic.
>   So step 2 is kestra calling an api endpoint with the batch it is supposed to process.  When all batches of step 2 are done ketra goes to step 3 and called an endpoint that does the aggregation and write to storage.
> C) Yes we need job scheduling.
> D) Why does edit preview show API data? We show EntityCache data unless it is stale.  If it is stale we trigger a job in the background to do a google to EntityCache sync job.  This is an async process as stale data is always returned to the client and flagged as stale so that the client can watch for the signal that the data has been updated in the background and can refetch it from the EntityCache. Refresh and Sync from API are synonymous those are jobs. Anytime we go to google for data is a job.
> E) If the data is comming from the EntityCache. I usually wait to update the EntityCache as a last step in a job.  Remember Job steps are single purpose.  an updateApiData step should NOT also update entity cache. That should be an updateEntityCache step. SO in a particular job if we do not need to run any aggregations on the complete dataset before we update the EntityCache we can do the update in batches. But there may be cases where we want to do an aggregation over the entire results before we update the EntityCahe.
>
> F) Yes Exports are to be kept in a known location so that the export can be linked to.

### 2.4 Answers to the specification questions, 2026-12-11

| Answer | Question of section 12           |
| ------ | -------------------------------- |
| 1      | Q12, step endpoint host          |
| 2      | Q7, lost-update guard            |
| 3      | Q13, connection checks           |
| 4      | Q17, pending overlay             |
| 5      | Q3, who creates schedules        |
| 6      | Q4, schedule types               |
| 7      | Q5, selection of a scheduled job |
| 8      | Q2, schedule UI                  |

<!-- prettier-ignore -->
> 1) The worker service
> 2) Last write wins
> 3) Only actions that read and write data via APIs are jobs. So a health check or a Drive Picker operation would be excluded.
> 4) When the grid loads a stale item and a background job is refreshing that value the cell is pending, but shows the stale data.
> 5) No change to current policy. Same view and edit permissions apply
> 6) Agreed
> 7) For v0 just the fixed list when schedule is made. I want to add eventually a smart sync for example ideas like: Device with less that 20% of storage space left, Device in the libraryCart orgUnit.  These would at execution time create a dynamic list based on a rule.
> For a sync: we need to have the idea of a fleed sync, and a subset sync. "Sync All Devices" vs "Sync Devices By Id"
> 8)  Agreed.

### 2.5 Approval, 2026-12-11

The specification reads answer 4 as follows.
A grid cell is pending while any job works on that entity. The cell shows the current cached value.
The marker comes from execution state: the entities that a running execution holds, from its jobConfig and its batch state.
No PostgreSQL row per entity carries the marker.

The marker covers a background sync and a write job on that entity.
The owner approved the specification with this reading. Owner: "That is correct go ahead".

## 3. Terms

One name for one thing. The document uses only these names.

| Term              | Meaning                                                                                                                               | Source        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Job               | One requested piece of work with one `jobId`, one `jobConfig.json`, and one job type.                                                 | R7, R8        |
| Job type          | The kind of work, for example `deviceUpdate`. The type selects the workflow. The display prefix (UPD, REF) stays.                     | Flow, Example |
| Workflow          | The Kestra flow that runs every execution of one job type. It holds orchestration only.                                               | R2, B         |
| Execution         | One run of a job, with one `executionId`. A one-off job has one execution. A scheduled job has many.                                  | R3, R4        |
| Step              | One single-purpose unit of an execution, for example `updateApiData` or `updateEntityCache`. Each step is one API endpoint call.      | B, E          |
| Batch             | One slice of the job data that one call of a step processes. Batches of one step run in parallel.                                     | Flow, B       |
| Schedule          | The timing rule that starts new executions of one job.                                                                                | R4, C         |
| Step endpoint     | The HTTP endpoint that Kestra calls for one step or one batch of a step. It holds the business logic.                                 | B             |
| jobConfig         | The file `{jobId}/jobConfig.json`. It holds the job metadata and the job data.                                                        | R7, R11, R12  |
| Job metadata      | The values that the workflow needs to run: IDs, type, workflow, customer, batch size, requester.                                      | R11           |
| Job data          | The values that Google needs, in any shape that is convenient to record. A step transforms them.                                      | R12           |
| batch file        | `{jobId}/{executionId}/{stepName}/batch[N].json`, the input of batch N of one step.                                                   | Flow          |
| batchResults file | `{jobId}/{executionId}/{stepName}/batchResults[N].json`, the outcome of batch N of one step.                                          | Flow          |
| results           | The file `{jobId}/{executionId}/results.json`, the final status of one execution.                                                     | R13           |
| EntityCache       | The PostgreSQL entity records (`cc.devices`, `cc.users`, `cc.org_units`, `cc.user_attribute_categories`) and their Redis query cache. | D, E, J18     |
| Stale             | An EntityCache row older than its freshness window.                                                                                   | D             |

## 4. PostgreSQL model

PostgreSQL holds job metadata and execution state only [Pattern rule, R8, R9].
No table holds a per-entity row of a job [Per-row rule].
Greenfield: the migrations change in place, and development databases rebuild [Greenfield].

### 4.1 `cc.jobs` — job metadata

One row per job. It replaces the current `cc.jobs` (`mig/017-jobs.sql:15-69`).
The row holds what the workflow needs [R11] and what the job visibility predicate reads (section 10).

| Column                   | Rule                                                                             | Source                                    |
| ------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `job_id`                 | `uuid` primary key. Names the `{jobId}` folder.                                  | R6                                        |
| `display_id`             | The display ID with its prefix, for example `UPD-001`. Unchanged rule.           | Today, `mig/017-jobs.sql:17`              |
| `customer_id`            | The customer.                                                                    | R11                                       |
| `type`                   | The job type of section 7.                                                       | Flow                                      |
| `workflow`               | The Kestra flow ID of the type.                                                  | Flow, R11                                 |
| `requested_by`           | The principal that created the job. Section 10 reads it.                         | R8, `mig/017-jobs.sql:120-131`            |
| `created_at`             | Creation time.                                                                   | R8, Example `createdOn`                   |
| `config_path`            | `{jobId}/jobConfig.json`, relative to the storage root.                          | R6, R7                                    |
| `batch_size`             | The batch size at creation.                                                      | R11, J3                                   |
| `target_count`           | The item count of the job data. Null for a type whose data is "all entities".    | Today                                     |
| `target_org_unit_paths`  | The distinct OrgUnit paths of the targets. Unchanged rule.                       | Today, `mig/039-ou-scoped-access.sql:792` |
| `correlation_id`         | The correlation ID of the request that created the job.                          | Today                                     |
| `revision`, `changed_at` | Raised on each change of the job or its executions. The event stream carries it. | Today                                     |

Removed from the job row: `status`, the six counters, `started_at`, `finished_at`, `phase*`, `failure`, `cancel_*`, `admitted_at`, `generation`, `scope_kind`.
Status and counters move to the execution row [R9].

### 4.2 `cc.job_executions` — execution state

One row per execution [R3, R4, R9]. New table. No current table holds an execution (`mig/017-jobs.sql:15-69`).

| Column                                       | Rule                                                                                                                  | Source                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `execution_id`                               | `uuid` primary key. Names the `{jobId}/{executionId}` folder.                                                         | R6                                                                           |
| `job_id`                                     | References `cc.jobs`.                                                                                                 | R3, R4                                                                       |
| `number`                                     | 1, 2, 3 within the job. A one-off job has only 1.                                                                     | R3                                                                           |
| `trigger`                                    | `start` (a person or a parent workflow) or `schedule`.                                                                | R4, C                                                                        |
| `kestra_execution_id`                        | The Kestra execution. The application ID stays independent of it.                                                     | `docs/portfolio/03-architecture.md:213`                                      |
| `status`                                     | `queued`, `running`, `awaiting-devices`, `completed`, `completed-with-errors`, `failed`, `needs-review`, `cancelled`. | R9, today's set `mig/017-jobs.sql:22-23` without `accepted` and `held` (J12) |
| `current_step`                               | The step name that runs now.                                                                                          | R9                                                                           |
| `folder_path`                                | `{jobId}/{executionId}`.                                                                                              | Flow line 41                                                                 |
| `success_count`, `failure_count`             | Item counts from the results.                                                                                         | Flow line 41, J15                                                            |
| `failure`                                    | The execution failure code, from today's code set.                                                                    | Today `mig/017-jobs.sql:44-48`                                               |
| `started_at`, `finished_at`                  | Start of the first step and end of the last step.                                                                     | Flow line 41                                                                 |
| `cancel_requested_at`, `cancel_requested_by` | The universal cancel request.                                                                                         | J9, today `mig/017-jobs.sql:36-37`                                           |

### 4.3 `cc.job_execution_steps` and `cc.job_execution_batches` — step and batch state

These rows carry state only: status, counts, and times. They never carry an entity ID or an entity value [Per-row rule].
They feed the live progress of section 9 [R9].

`cc.job_execution_steps`, primary key `(execution_id, step_name)`:

| Column                        | Rule                                                                 |
| ----------------------------- | -------------------------------------------------------------------- |
| `position`                    | Order of the step in the workflow.                                   |
| `status`                      | `pending`, `running`, `succeeded`, `failed`, `cancelled`, `skipped`. |
| `batch_count`, `batches_done` | Null for a step without batches.                                     |
| `started_at`, `finished_at`   | Step times.                                                          |

`cc.job_execution_batches`, primary key `(execution_id, step_name, batch)`:

| Column                                         | Rule                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `status`                                       | `pending`, `running`, `succeeded`, `failed`, `cancelled`.                     |
| `attempt`                                      | The Kestra task attempt that holds the batch. A stale attempt gets a refusal. |
| `item_count`, `success_count`, `failure_count` | Counts from the batchResults file.                                            |
| `started_at`, `finished_at`                    | Batch times.                                                                  |

A job of 100,000 items with a batch size of 500 adds 200 batch rows per step.
`attempt` keeps the duplicate-request fence that `docs/portfolio/03-architecture.md:238-240` requires.

### 4.4 `cc.job_schedules` — schedules

One row per scheduled job [R4, C]. New table. Section 12 settles its columns [Q1 to Q5].

| Column                                                 | Rule                                                                                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `schedule_id`                                          | `uuid` primary key.                                                                                                               |
| `job_id`                                               | References `cc.jobs`. Unique: one schedule per job.                                                                               |
| `rule`                                                 | The timing rule is daily, weekly on chosen days, or monthly on one day [Answer 6]. Each rule has a time and an optional end date. |
| `timezone`                                             | IANA zone of the rule.                                                                                                            |
| `enabled`                                              | False stops new executions. Existing executions stay.                                                                             |
| `created_by`, `created_at`, `changed_by`, `changed_at` | Who and when.                                                                                                                     |
| `kestra_flow_id`                                       | The Kestra flow that carries the trigger (section 6.6).                                                                           |

Engineering note, 2026-12-13. The owner answered the monthly-day question on 2026-12-11:
"As for the day each month. Jobs dont run on a specific day they run on like 'every other friday', 'First day of the month', 'last day of the month', 'every 2nd wednesday', 'every 5th sunday'."
The row therefore stores four kinds: `daily`, `weekly` on chosen ISO weekdays with a week interval, `monthly-day` on the first or last day, and `monthly-weekday` on the 1st to 5th or last named weekday.
A month without the named fifth weekday has no run.
The schedule takes no free cron text.
The schedule body carries its own zone. An absent zone takes the customer time zone setting, which has its own revision chain and route; the built-in value is `America/New_York` until a platform administrator saves another zone.
A job repeats only when its type is `deviceUpdate`, `deviceCommand` with the `reboot` action, `deviceExport`, `userAttributeUpdate`, `deviceFullSync`, or `userFullSync`.
Scheduled full syncs are allowed (eng-lead ruling, 2026-12-13).

Engineering note, 2026-12-15. The API builds one Kestra flow for each schedule and sends it as `application/x-yaml`.
The flow holds one `Schedule` trigger in the schedule zone and `Expression` conditions that name the zone.
The flow sets `recoverMissedSchedules: NONE`.
The flow runs `claim` with `scheduleClaim`, then runs `Subflow` with the registered workflow of the job type (`job_execution` or `job_execution_poll`) and `trigger: schedule` only when the claim answers `run` true.
The flow holds no `concurrency` block and no job type or step name.

`cc.claim_job_schedule_run` locks the job row and records one `overlap` row in `cc.job_schedule_skips` while the job holds a non-terminal execution.
It starts no queue and no catch-up run.
At `begin`, `cc.begin_job_execution` revalidates the run subject and its current authority. The run subject is the job requester for `start` and the schedule creator for `schedule`.
A refused run records a failed execution with `permission-changed` and writes `results.json`.
A refused `schedule` run pauses its schedule with `paused_reason` `permission-changed` and keeps `changed_by`.

A `schedule` run of `deviceFullSync` or `userFullSync` skips the 7b supersede check.
Each schedule write holds the job row lock across the Kestra calls in one transaction.
A Kestra fault rolls the row back and answers 503 `orchestration-unavailable`.
Each schedule flow carries one operation label.
Cleanup after a commit fault rechecks that label under the job row lock before it deletes the flow.

The API seeds the two system full sync schedules on each start.
The reserved creator holds no grant.
The run-time check skips a system schedule.
Delete answers 409 `schedule-protected`.

### 4.5 Tables that stay

| Table                                                                                                           | Why it stays                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cc.job_settings_revisions` (`mig/031-job-batches.sql:84-94`)                                                   | Job settings history (J4). The settings feed the workflow concurrency [Q6].                                                                                   |
| `cc.job_activity_seen` (`mig/017-jobs.sql:90-93`)                                                               | One time per person for the activity marker. No job data.                                                                                                     |
| `cc.job_detail_items`, `_loads`, `_reads` (`mig/036-job-detail.sql:15,71,82`)                                   | The owner-approved read cache J17. It loads from batchResults files and empties itself. It stays [Q11].                                                       |
| `cc.job_publications` (`mig/017-jobs.sql:96-109`)                                                               | The event outbox. The relay deletes each row after delivery. Section 9.                                                                                       |
| EntityCache tables                                                                                              | Entity records live in PostgreSQL (J18).                                                                                                                      |
| `cc.device_sync_state`, `cc.user_sync_state` (`mig/016-device-inventory.sql:6`, `mig/019-user-inventory.sql:8`) | Only the cache columns stay: `generation`, `observed_at`, `device_count`. The `sync_*` and `follow_up_*` columns leave, because sync executions replace them. |

### 4.6 Tables that the new model replaces

| Current table                                                                                                                                  | Evidence                                                                                            | Replacement                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `cc.jobs` status and counters                                                                                                                  | `mig/017-jobs.sql:15-69`                                                                            | `cc.jobs` metadata and `cc.job_executions`                                    |
| `cc.job_batches`                                                                                                                               | `mig/031-job-batches.sql:13-54`                                                                     | `cc.job_execution_batches` (state only)                                       |
| `cc.job_audit_files`                                                                                                                           | `mig/031-job-batches.sql:117-129`                                                                   | The folder layout of section 5. The path is the index.                        |
| Replaced job staging table (dropped in `049-sync-cleanup.sql`)                                                                                 | `mig/017-jobs.sql:81-87`                                                                            | jobConfig data and batch files                                                |
| Replaced entity sync job and batch tables (dropped in `049-sync-cleanup.sql`)                                                                  | `mig/016-device-inventory.sql:107,126`                                                              | jobConfig data and batch files                                                |
| `cc.device_update_previews`, `_changes`, `_preview_targets`, `_target_fields`                                                                  | `mig/017-device-write-jobs.sql:17,60,76,96`                                                         | No storage. Section 8. [A]                                                    |
| `cc.device_update_jobs`                                                                                                                        | `mig/017-device-write-jobs.sql:116`                                                                 | jobConfig options and metadata                                                |
| `cc.device_write_overlays`                                                                                                                     | `mig/017-device-write-jobs.sql:154`                                                                 | No storage. The pending marker of section 9 replaces it [Answer 4, Approval]. |
| `cc.device_export_jobs`, `cc.device_export_targets`                                                                                            | `mig/017-device-file-jobs.sql:11,64`                                                                | jobConfig and the export file                                                 |
| `cc.device_import_jobs`, `_changes`, `_rejections`, `_warnings`                                                                                | `mig/017-device-file-jobs.sql:76,140,170,183`                                                       | jobConfig and the validation results file                                     |
| `cc.user_category_plans`, `cc.user_schema_change_jobs`                                                                                         | `mig/024-user-attribute-categories.sql:25,62`                                                       | jobConfig                                                                     |
| `cc.user_attribute_previews`, `_preview_changes`, `_preview_targets`, `_target_values`, `_preview_categories`, `cc.user_attribute_update_jobs` | `mig/027-user-attribute-values.sql:37,64,81,96,116`, `mig/028-user-attribute-preview-routes.sql:67` | No preview storage [A]. jobConfig for the job.                                |
| `cc.artifacts` rows of job files                                                                                                               | `mig/001-foundation.sql:1-18`                                                                       | Known paths of section 5 [R6].                                                |

The SQL functions of the old pipeline leave with their tables.
Examples: `cc.reserve_job_batches`, `cc.fan_in_job_batches` (`mig/031-job-batches.sql:149-252`), `cc.publish_job_batch_version` (`mig/034-job-batch-runner.sql`), `cc.purge_jobs` (`mig/020-user-sync.sql:473-598`).

## 5. Storage layout and file contracts

### 5.1 Layout

All job files sit under the storage root `config.artifacts.location` (`api/src/app/storage/storage.service.ts:134`) [R6].

```text
{jobId}/jobConfig.json
{jobId}/{executionId}/{stepName}/batch[N].json
{jobId}/{executionId}/{stepName}/batchResults[N].json
{jobId}/{executionId}/{stepName}/batchResults[N].round[R].json
{jobId}/{executionId}/results.json
{jobId}/{executionId}/export.csv          (export types only, decision F)
{jobId}/upload.csv                        (import types only, slice 9b)
```

Note, 2026-12-15 (slice 9b, Ruling 1, owner answer 1): an upload is its own job file.
`{jobId}/upload.csv` holds the raw upload text.
`jobConfig` `options.source` names it by its relative path.
`jobConfig` `data.devices` stays empty.
A Drive source lands at the same path, written by `readSource` as the person.
A revalidation job names the stored path of the named job in `options.source`.

- `N` starts at 0, as the Flow shows (`batch[0-...]`).
- The batch files of a step sit in the folder of the step that reads them. Step 1 writes them [Flow].
- A step without batches writes `{stepName}/batchResults[0].json` only.
- Every file is one JSON document with a trailing newline, as today (`libs/application-contracts/src/lib/job-batch-files.ts:11-16`). The export file is the exception.
- A file is written once. A retried step that finds its output file returns that file and makes no new Google call.
- Today's flat `<artifactId>.<attemptId>` names leave (`deployment/storage/index.mjs:161-165`) [R6].

### 5.2 Retention

Every file is kept indefinitely [R10, Pattern rule]. These deletions leave the code:

| Deletion today                                                  | Evidence                                                                                  |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Hourly purge of expired artifacts                               | `api/src/app/storage/storage.service.ts:282-294`, `api/src/app/storage/purge-timer.ts:12` |
| Export files and Drive import sources after 30 days             | `worker/src/device-export-store.ts:153-160`, `deployment/storage/index.mjs:12`            |
| CSV uploads after 30 days                                       | `api/src/app/storage/storage.service.ts:105-106,208-219`                                  |
| Replaced round result versions after 24 hours                   | `mig/034-job-batch-runner.sql:418-444`                                                    |
| Refresh jobs after 7 days, import and export rows after 30 days | `mig/020-user-sync.sql:544-581`                                                           |

Job rows and execution rows are also kept indefinitely [R10].

### 5.3 `jobConfig.json`

The API writes it once, when the job is created, from the job metadata and the EntityCache data [R7, Flow].
The owner's example is the base. JSON form of the owner's example, keys unchanged:

```json
{
  "type": "deviceUpdate",
  "createdBy": "<principal id>",
  "createdOn": "2026-12-11T15:04:05Z",
  "options": { "location": "PS101 - Room 12" },
  "data": {
    "devices": [
      { "12345": { "location": "Room 11" } },
      { "41245": { "location": "Room 9" } },
      { "62335": { "location": "Room 04" } }
    ]
  }
}
```

Minimal additions, each for a stated need:

| Key                   | Need                                                         | Source                |
| --------------------- | ------------------------------------------------------------ | --------------------- |
| `jobId`, `customerId` | The file names its job and customer without a database read. | R7 "all the metadata" |
| `batchSize`           | Step 1 splits the data by this size.                         | R11, J3               |
| `correlationId`       | Logs of every step join on it.                               | Today                 |

Note, 2026-12-15 (slice 9b, Rulings 1 and 2, owner answers 1 and 2): a validation job keeps its rows in a file.
`options.source` names `{jobId}/upload.csv`, or the stored upload path that a revalidation reuses.
`data.devices` stays `[]`.
`options.mode`, `options.source`, and `options.statusPermissions` hold the import facts.
The job row `action` holds the mode.
The IMP steps refresh stale cache rows before `validateRows` compares them.

Note, 2026-12-17 (slice 9c, Rulings 3, 4, 6, and 10): a CHG jobConfig holds one item per device.
Each item holds field parts as `{before, requested}` and one status part as `{before, action, reason}`.
`options.notRun` maps a device ID and a change key to its not-run reason.
PostgreSQL holds no not-run row and no change row.
The CHG step merges the part answers into one success entry or one failure entry per device.
A failure entry holds the code of each part and the applied values.
The results cap charges each item one success entry and one failure entry.
The operation number of a change is the one-based position of its device item in `data.devices`.
The field change and the status change of one device share that number.

- `options` holds the requested change in the action contract: field, mode, and value (today's manifest `changes`, `api/src/app/jobs/job-planner.ts:404-420`).
- `data` holds each target entity and its current EntityCache values. These values are the before values for audit.
- The shape of `data` follows the job type, as R12 permits. A step transforms it into the Google request.
- A type whose data is "all entities" (full sync) holds the scope in `options` and an empty `data`.
- An upload import holds the uploaded text in `data`. A Drive import holds the Drive file ID in `options`.
- A scheduled job keeps one jobConfig. Each execution of a scheduled job uses the fixed list of its jobConfig in v0 [Answer 7]. A fleet sync type reads all entities at execution time.

### 5.4 Batch files

Step 1 (`split`) reads jobConfig `data` and writes one batch file per `batchSize` slice [Flow].
A batch file holds the slice in the same shape as `data`, plus its batch number:

```json
{ "batch": 0, "devices": [{ "12345": { "location": "Room 11" } }] }
```

The batch step reads `options` from jobConfig. A batch file never copies them.

### 5.5 batchResults files

A batchResults file uses the top-level shape of `results.json`: `success` and `failure` arrays [Example].
Each item is keyed by the entity ID. Today's result file lacks the entity ID (`libs/application-contracts/src/lib/job-batch-files.ts:289-337`). This change adds it.
Each item object holds the applied values, as in the owner's example.
It also holds today's per-item detail fields where they apply (`libs/application-contracts/src/lib/job-batch-files.ts:277-301`):

| Field                          | Meaning                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------- |
| `error`                        | Failure reason code, from today's reason set. The client maps codes to text. |
| `googleStatus`, `googleReason` | The Google answer.                                                           |
| `observedAt`                   | Time of the Google answer or read-back.                                      |
| `commandId`, `commandState`    | Command types only.                                                          |

A command issue step adds a third array `issued` for items that wait for their polls (section 7).
A batch keeps one progress file per Google round [Ruling Q8]. The path is `{jobId}/{executionId}/{stepName}/batchResults[N].round[R].json`. Every such file stays.

### 5.6 `results.json`

The `finalize` step writes it last [R13, B].
It concatenates the `success` and `failure` arrays of the data step, in batch order.
JSON form of the owner's example, with a minimal header that states the execution and its final status [R13]:

```json
{
  "jobId": "<jobId>",
  "executionId": "<executionId>",
  "status": "completed-with-errors",
  "startedAt": "2026-12-11T15:04:06Z",
  "finishedAt": "2026-12-11T15:05:40Z",
  "success": [
    { "12345": { "location": "PS101 - Room 12" } },
    { "41245": { "location": "PS101 - Room 12" } }
  ],
  "failure": [{ "62335": { "error": "device-not-found" } }]
}
```

- Cancelled, skipped, expired, and unknown items are failures with that code in `error`. No other array exists.
- An export type adds `outputs.exportPath`. An import validation adds `warnings` (section 7).
- The owner wrote `{ 62335: error:"device not found"  }`. Valid JSON needs the inner object, so this design writes `{ "62335": { "error": ... } }`.

### 5.7 Export file and link

An export writes `{jobId}/{executionId}/export.csv` [F].
The download route keeps its access check (`api/src/app/devices/device-exports.controller.ts:87-93`) and reads the file from that path.
The file never expires [R10, F]. A scheduled export has one file per execution. The current route serves the latest execution, and an execution number serves an earlier one [Q14].
A Sheet export also records the Sheet link in `outputs.sheetUrl` of results.json.

## 6. Kestra flow pattern

### 6.1 Rule

Kestra holds orchestration only: step order, parallel batches, retries, concurrency, timing, and the end branch [B, R2].
Each step is one call to a step endpoint. The endpoint holds the business logic [B].
Kestra passes job identity and file references only. No request body carries item data [J8, R5].

### 6.2 Generic workflow shape

Every job type follows this shape [Pattern rule]. A type omits a step that it does not need.

| Order | Step                                | Kestra task                                | Endpoint work                                                             | Source                                                    |
| ----- | ----------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------- |
| 0     | `begin`                             | One request                                | Create the execution row, revalidate the requester, return `executionId`. | R9, Flow "execution status is recorded"                   |
| 1     | `split`                             | One request                                | Read jobConfig, write the batch files, return the batch numbers.          | Flow step 1                                               |
| 2     | data step                           | `ForEach` over the batch numbers, parallel | Read batch N, transform, call Google, write batchResults N.               | Flow step 2, B                                            |
| 2a    | `verifyApiData`                     | Same `ForEach` body, after the data step   | Read back items with an unknown outcome.                                  | E single purpose, `docs/portfolio/03-architecture.md:248` |
| 2b    | `updateEntityCache` per batch       | Same `ForEach` body, last                  | Apply the successes of batch N to the EntityCache.                        | E                                                         |
| 3     | `aggregateDataset`                  | One request, after every batch             | Compute a whole-dataset result, for example removed entities.             | E                                                         |
| 3a    | `updateEntityCache` after aggregate | One request                                | Apply the aggregate to the EntityCache.                                   | E                                                         |
| 4     | `finalize`                          | One request                                | Write results.json, record the execution status and counts.               | Flow step 3, B, R13                                       |
| err   | Polls, then `finalize` with failure | Kestra `errors` branch                     | Polls read back a user write. `finalize` records `failed` and its code.   | R9                                                        |

A type uses step 2b or steps 3 and 3a, never both [E].
Section 7 states the mode of each type.

### 6.3 Sketch

This sketch shows the shape. It is not the final YAML.

```yaml
id: device_update
namespace: campus.application
inputs:
  - id: customerId
  - id: jobId
  - id: correlationId
tasks:
  - id: begin # POST /steps/begin {jobId}
  - id: split # POST /steps/split {jobId, executionId}
  - id: batches
    type: io.kestra.plugin.core.flow.ForEach
    values: '{{ outputs.split.batches }}'
    concurrencyLimit: '<Q6>'
    tasks:
      - id: updateApiData # POST /steps/updateApiData {jobId, executionId, batch}
      - id: verifyApiData # POST /steps/verifyApiData {jobId, executionId, batch}
      - id: updateEntityCache # POST /steps/updateEntityCache {jobId, executionId, batch}
  - id: finalize # POST /steps/finalize {jobId, executionId}
errors:
  - id: finalizeFailed # POST /steps/finalize {jobId, executionId, failed: true}
```

Each request task keeps today's timeout, retry, and dispatch token (`kestra/job-batch.yaml:24-53`).

### 6.4 Inputs

The API starts an execution with `customerId`, `jobId`, and `correlationId` only [R11, J8].
The `begin` step returns `executionId`. Later tasks pass it from the task output.
Step endpoints read jobConfig, batch files, and settings themselves. Kestra never reads a job file [B].
The `begin` step runs for one-off and scheduled executions alike, so both follow one pattern [Pattern rule].

### 6.5 Retries, concurrency, cancel

- Retries: the Kestra `retry` of each request task [B]. Today's retry form stays (`kestra/job-batch.yaml:49-53`).
- An endpoint answers 200 for a fenced attempt or a finished batch, so a retry never sends a batch twice. Today's rule stays (`kestra/job-batch.yaml:47-48`).
- Parallelism: the `ForEach` `concurrencyLimit` [B]. The install-wide pool of J10 needs a Kestra mechanism [Q6].
- Cancel: the API records the cancel request on the execution row (J9). Each batch endpoint reads it before each Google round. Unsent items become `cancelled` failures. Kestra then runs the remaining steps, so `finalize` always writes results.json.

### 6.6 Schedule trigger

Kestra owns the timer [Ruling Q1].
The API writes the `cc.job_schedules` row (metadata [R8, R11]) and deploys one small flow per schedule.
That flow holds a Kestra `Schedule` trigger and one `Subflow` task. The task starts the job type workflow with the job inputs.
Reasons:

- Timing is orchestration. B places orchestration in Kestra.
- `docs/portfolio/03-architecture.md:21` already assigns scheduling to Kestra flows.
- The other choice, an application table that the API evaluates on a timer, puts orchestration back in the API. That is the job service tick that B retires.
- The API already deploys flows through the Kestra REST API (`api/src/app/orchestration/orchestration.service.ts:56-76`).

A disabled or deleted schedule disables or deletes its Kestra flow.

### 6.7 The API job service timer and the end check

The 5-second timer (`api/src/app/jobs/job-service.process.ts`) runs three duties side by side.
The event relay delivers publication rows (section 3.6). The settlement ends each lost password reset (S4 design section 3.5). The end check finishes a job whose Kestra execution ended while its worker died (eng-lead ruling R41 (c)).

The old tick duties other than the relay moved to Kestra:
file, category, and value recovery to the Kestra retry and the `errors` branch; batch recovery and closing writes to the Kestra retry and `finalize`; batch dispatch to the Kestra `ForEach`; command polls to the `pollCommands` step (section 7); detail cache expiry to the `job_detail_expiry` schedule flow; and sync follow-ups after an OU change to the `orgUnitSync` workflow. The user-kind admission was removed, because no job blocks another (J1). The API planner left; the `split` step replaces it.

The end check works as follows:

- One run claims at most 10 due open executions through `cc.claim_open_executions(10)` (migration 094). The claim uses `FOR UPDATE OF e SKIP LOCKED`, takes no lock on a job row, and moves `end_check_at` 60 seconds ahead. That database claim is the lock across API processes. A row is due when it is open, its job is not deleted, `end_tries` is below 5, `end_check_at` is empty or past, and its Kestra execution ID matches `^[A-Za-z0-9_-]{1,64}$`. Password resets hold `api:<job>` IDs, so the check never claims them.
- For each claimed row, in order, `OrchestrationService.jobFlowEnded(kestraExecutionId, old)` asks Kestra whether the execution ended. The execution read has an 8 MB limit, because a job with 100 batches exceeds the API default of 64 KB. Every ended answer needs both rules. First, the state rule: the state is one of the eight ended states of Kestra 1.3.37 (`SUCCESS`, `WARNING`, `FAILED`, `KILLED`, `CANCELLED`, `RETRIED`, `SKIPPED`, `RESUBMITTED`). A 404 replaces only that state rule. It counts only for a row older than 10 minutes when `healthy()` passes after the 404. A wrong address answers 404 for every job, and a young row asks no health question. Second, the batch-flow rule, checked on both paths (an ended state and a qualified 404): a search with the original parent ID in `triggerExecutionId`, the nine living states in `state`, and `size=1` answers a numeric `total` of 0. A living or unknown state, a living batch flow, a young row, a failed health check, a failed or unreadable search, a 401, a 5xx, or a timeout ends nothing.
- For each ended execution, the check calls `cc.record_end_try(executionId, tries)` first and starts the small `job_finalize` flow only when that record answers true. The record adds one try when the row is still open and `end_tries` equals the claimed value, and it sets the next check 5 minutes, 30 minutes, 3 hours, and 24 hours after tries 1 to 4. Each start logs one line with the job ID, the execution ID, and `try N of 5`. A fault of one row leaves the other rows. No transaction is open during a Kestra call.
- `job_finalize` (deployment/kestra/job-finalize.yaml) takes the customer, job, correlation, and execution IDs from the database, never from a person. Its one request is the `finalizeFailed` request of `job_execution` with `failed: true` and no task retry, so one task attempt runs. The flow concurrency is 1 with `QUEUE`. Kestra's HTTP client sends the request of one 503 answer a second time about a second apart, as it does for the other job flows. That repeat stays inside the one task attempt: it starts no second flow and sends no second Google write, and a repeated `finalize` answers `done` without a second finish event. The worker runs `finalize` and writes the outcome, so a job with a failed batch gets the outcomes of the errors branch.

The end check never does the following. It never restarts or replays a Kestra execution, because that would run a failed batch again and send to Google again. It never starts a batch or a `begin` call. No SQL of the check writes an execution status, a count, or an outcome. It never ends a job while its flow or one of its batch flows lives. After five tries the job stays `running` and the log names it; that limit is accepted.

## 7. Job types

### 7.1 Step names

| Step                            | Single purpose                                                    | Source                                     |
| ------------------------------- | ----------------------------------------------------------------- | ------------------------------------------ |
| `split`                         | Write batch files from jobConfig.                                 | Flow step 1                                |
| `updateApiData`                 | Send the batch changes to Google.                                 | E (owner's name)                           |
| `fetchFromApi`                  | Read entities from Google by ID.                                  | D, R1                                      |
| `listFromApi`                   | Read a full Google listing page by page, one batch file per page. | R1                                         |
| `verifyApiData`                 | Read back unknown outcomes.                                       | E, `docs/portfolio/03-architecture.md:248` |
| `issueCommands`, `pollCommands` | Issue device commands, then poll them to their end.               | Today's command lifecycle                  |
| `readSource`                    | Read an import source from Drive or from jobConfig text.          | R1                                         |
| `selectStale`                   | Mark each import row stale or fresh from the EntityCache.         | Slice 9b, 2026-12-15                       |
| `validateRows`                  | Compare import rows with the EntityCache.                         | Today (IMP)                                |
| `buildExport`                   | Render rows of a batch to export text.                            | Today (EXP)                                |
| `aggregateDataset`              | Compute a whole-dataset result.                                   | E                                          |
| `updateEntityCache`             | Write results to the EntityCache.                                 | E (owner's name)                           |
| `updateEntityCacheAggregate`    | Write an aggregate result to the EntityCache.                     | Engineering note, 2026-12-12               |
| `writeSheet`                    | Create and fill a Google Sheet from the export file.              | Today (EXP)                                |
| `finalize`                      | Write results.json and the execution status.                      | Flow step 3, R13                           |

Note, 2026-12-15 (slice 9b, Ruling 2, owner answer 2): the IMP type adds the step `selectStale`.
It marks each candidate device stale or fresh from the EntityCache with no Google call.
`fetchFromApi` reads only the stale devices.
`updateEntityCache` writes those devices to the EntityCache.
`validateRows` compares each candidate row against the fresh cache.
A header refusal in `readSource` ends the execution `failed` without a batch.
An upload is its own job file at `{jobId}/upload.csv` (Ruling 1, owner answer 1).

### 7.2 Per-type table

`begin` and `finalize` run in every type and are left out of the step column.
"Batch" means step 2b of section 6.2. "Aggregate" means steps 3 and 3a.

Engineering note, 2026-12-12: the cache write after an aggregate takes the name `updateEntityCacheAggregate`.
Eng-lead ruling 1 of the slice 7b card names it.
The batched write keeps `updateEntityCache`.
The four aggregate types are `deviceFullSync`, `userFullSync`, `orgUnitSync`, and `userSchemaSync`.
One execution then holds one row per step name and one folder per step.

The listing of a full type writes one round file per Google page as `listFromApi/batchResults[0].round[R].json` (eng-lead ruling 4).
The round files hold the same pages that the rows below name as `listFromApi/batch[N]`.
The final file `listFromApi/batchResults[0].json` holds the page counts, the listing start, and the battery outcome.

Engineering note, 2026-12-14: the aggregate keeps its per-item evidence in write-once job files.
A removal slice writes its intent before the soft delete and its result after it.
A battery slice writes its before-records before the upsert.
It writes its changed fields after the upsert.

The aggregate writes one execution slice row per applied slice.
That row holds counts only.
`cc.job_execution_slices` keeps metadata, counts, and status.
No entity ID and no battery value enters PostgreSQL (owner rule section 1, review round 5 R12).

The SQL write answers `stale` when its boundary check observes a newer row.
The worker then re-reads the boundary and retries.
Its result is the changed fields of its own write (review round 5 R11).

Engineering note, 2026-12-14 (review round 6): the battery write payload keeps only the rows that the boundary held.
A row that is absent at the boundary is not locked by `FOR UPDATE`.
A concurrent insert otherwise makes the updater change a row outside the checked boundary.
Such a row keeps its own writer's value and this execution reports no battery outcome for it.
The boundary answer that refuses a slice writes its refreshed before-record, or its narrowed intent, before the refusal.
The cap of eight answers is per invocation.
The durable attempt keeps growing, so a later invocation recovers from the newest evidence (review round 6 R13).

| Type (prefix)                    | Steps                                                                                                         | Cache mode                                | Files beyond jobConfig and results                                                                                | Change from today                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deviceUpdate` (UPD)             | `split`, ForEach [`updateApiData`, `verifyApiData`, `updateEntityCache`]                                      | Batch                                     | `updateApiData/batch[N]`, `batchResults[N]`, `verifyApiData/batchResults[N]`, `updateEntityCache/batchResults[N]` | Split moves from the API planner (`api/src/app/jobs/job-planner.ts:387-420`) to a step. Cache writes move out of the round publish (`mig/034-job-batch-runner.sql:242,284`) into their own step.                                                                                                                  |
| `deviceStatus` (STS)             | Same as UPD                                                                                                   | Batch                                     | Same as UPD                                                                                                       | Same as UPD. Worker call stays (`worker/src/job-batch-runner.ts:1156`).                                                                                                                                                                                                                                           |
| `deviceCommand` (CMD)            | `split`, ForEach [`issueCommands`], `pollCommands` loop, ForEach [`updateEntityCache`]                        | Batch, after polls                        | `issueCommands/...`, `pollCommands/batchResults[N]` per poll round                                                | The tick-driven poll flow `kestra/device-command-poll.yaml` becomes a step loop [Q10].                                                                                                                                                                                                                            |
| `deviceImportApply` (CHG)        | Same as UPD                                                                                                   | Batch                                     | Same as UPD                                                                                                       | jobConfig data comes from the validation results file, not from `cc.device_import_changes` (`mig/017-device-file-jobs.sql:140`).                                                                                                                                                                                  |
| `deviceImportValidate` (IMP)     | `readSource`, `split`, ForEach [`validateRows`]                                                               | None                                      | `readSource/batchResults[0]` (source rows), `validateRows/...`, results with `warnings`                           | Change, rejection, and warning rows leave PostgreSQL (`mig/017-device-file-jobs.sql:140-183`). The review screen reads results.json.                                                                                                                                                                              |
| `deviceExport` (EXP)             | `split`, ForEach [`buildExport`], `aggregateDataset` (join parts), optional `writeSheet`                      | None                                      | `buildExport/...`, `export.csv`                                                                                   | `cc.device_export_targets` leaves. The 30-day expiry leaves [F].                                                                                                                                                                                                                                                  |
| `deviceSync` (REF), selection    | `split`, ForEach [`fetchFromApi`, `updateEntityCache`]                                                        | Batch                                     | `fetchFromApi/batch[N]` (IDs), `batchResults[N]` (Google rows)                                                    | Replaces `kestra/entity-sync.yaml` and the old entity sync tables. Today it already uses `ForEach` (`kestra/entity-sync.yaml:17-20`).                                                                                                                                                                             |
| `deviceFullSync` (REF)           | `listFromApi`, ForEach [`updateEntityCache`], `aggregateDataset` (absent IDs), `updateEntityCache` (removals) | Batch for upserts, aggregate for removals | `listFromApi/batch[N]` (pages)                                                                                    | Replaces `kestra/device-sync.yaml` and the old full-sync staging (`worker/src/device-sync.ts:472,520`). Removal needs the whole listing [E].                                                                                                                                                                      |
| `userSync`, `userFullSync` (REF) | As `deviceSync` and `deviceFullSync`                                                                          | As the device types                       | As the device types                                                                                               | Replaces `kestra/user-sync.yaml` and the old user sync request (`mig/039-ou-scoped-access.sql:1625,2141`).                                                                                                                                                                                                        |
| `orgUnitSync` (REF)              | `listFromApi`, `aggregateDataset` (tree diff), `updateEntityCache`                                            | Aggregate                                 | `listFromApi/batchResults[0]` (tree)                                                                              | New job. Replaces the inline refresh (`api/src/app/access/org-unit-refresh-port.ts:121-140`, `mig/039-ou-scoped-access.sql:527`). A changed path starts `deviceFullSync` and `userFullSync` jobs through a Kestra `If` and `Subflow`. That replaces the follow-up marks (`mig/039-ou-scoped-access.sql:572-640`). |
| `userSchemaSync` (REF)           | `listFromApi`, `aggregateDataset` (replace set), `updateEntityCache`                                          | Aggregate                                 | `listFromApi/batchResults[0]` (schemas)                                                                           | New job. Replaces the inline category read (`api/src/app/users/user-attribute-categories.ts:90-145`).                                                                                                                                                                                                             |
| `userSchemaChange` (CAT)         | `split`, ForEach [`updateApiData`, `updateEntityCache`]                                                       | Batch                                     | `updateApiData/...`                                                                                               | Plan leaves `cc.user_category_plans` for jobConfig (`mig/024-user-attribute-categories.sql:25`). Worker calls stay (`worker/src/user-schema-change.ts:391,405,417`).                                                                                                                                              |
| `userAttributeUpdate` (UAT)      | Same as UPD                                                                                                   | Batch                                     | Same as UPD                                                                                                       | Per-user rows leave PostgreSQL (`mig/027-user-attribute-values.sql:81-109`). Today's sequential single task (`kestra/user-attribute-update.yaml:17-20`) becomes parallel batches.                                                                                                                                 |

Note, 2026-12-15 (slice 9b, Rulings 1 and 2, owner answers 1 and 2): the `deviceImportValidate` row runs `readSource`, `split`, then ForEach [`selectStale`, `fetchFromApi`, `updateEntityCache`, `validateRows`].
`readSource` writes a Drive source to `{jobId}/upload.csv` and parses the source.
The upload route writes the raw upload text to the same path.
Only a stale candidate row goes to Google.
The validation job reports `completed-with-errors` when no row proposes and a row rejects.

Note, 2026-12-17 (slice 9c, Rulings 3, 4, 6, and 10): the `deviceImportApply` row reads its data from the validation results file.
Execute writes one CHG job through `JobStart.create` and `JobStart.launch`.
The CHG jobConfig holds one item per eligible device in source row order.
`options.notRun` holds every left-out change with its reason.
The merged entry of a device holds its field part and its status part.
The operation number of a change is the one-based item position in `data.devices`.

Every flow file under `kestra/` that a row names leaves, with `kestra/job-batch.yaml` and `device-update-reconcile.yaml`.
Section 12 states the reconcile replacement [Q9].

Answer 7 names a fleet sync ("Sync All Devices") and a subset sync ("Sync Devices By Id").
`deviceFullSync` and `userFullSync` are fleet syncs. `deviceSync` and `userSync` are subset syncs [Answer 7].

### 7.3 Reads from Google that become jobs

Every read from Google is a job [R1, D]. These inline reads change:

| Inline read today                                                      | Evidence                                                                                                                                            | New path                                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Device fresh read at edit preview                                      | `api/src/app/devices/device-updates.controller.ts:132-143`, `api/src/app/devices/device-fresh-read.ts:155,171`                                      | Removed. Preview reads the EntityCache (section 8).                |
| UAT preview user read                                                  | `api/src/app/users/user-attribute-previews.ts:990,1106`                                                                                             | Removed. Preview reads `cc.users`.                                 |
| User schema category read                                              | `api/src/app/users/user-attribute-categories.ts:90-145`                                                                                             | Cache answer with a stale flag, plus a `userSchemaSync` job.       |
| OU tree refresh                                                        | `api/src/app/access/org-unit-refresh-port.ts:121-140`                                                                                               | `orgUnitSync` job.                                                 |
| Device OU tree for the editor                                          | `api/src/app/devices/device-updates.controller.ts:78,108`                                                                                           | Reads `cc.org_units` with a stale flag, plus an `orgUnitSync` job. |
| Connection health, write-access probe, school references, Drive picker | `api/src/app/devices/device-write-access.ts:210`, `api/src/app/auth/google-connection.service.ts:433,536`, `api/src/app/drive/drive.service.ts:278` | They stay inline and are no jobs [Answer 3].                       |

Engineering note, 2026-12-15 (slice 7c1): `orgUnitSync` writes the OrgUnit hierarchy and units through `cc.apply_org_unit_sync`.
The apply function fences on the customer, the job, and the type.
It checks the job generation and refuses an older read.
The worker passes the tree baseline hash that it compared against.
The function records one metadata row per accepted job read in `cc.org_unit_sync_applies`: the job, read time, customer, baseline hash, path-change decision, and apply time.
No entity field enters that table. Entity evidence stays in job files.
A retried read of the same job replays its accepted decision.
A listing with a changed baseline answers `baselineChanged` so the worker recomputes the changed fields.
It publishes the complete tree through `cc.publish_org_units` and records `org-units-refreshed`.
The hierarchy failure comes from the latest failed `orgUnitSync` execution (Ruling 8). `userSchemaSync` follows the stale, Refresh, and claim rules of that note, and the categories answer carries no stale flag.
No new write sets `cc.org_unit_hierarchy.failure`.

Ruling 4: a read answers the cache and starts one job when the cache is stale.
The route `GET api/access/org-units` applies this rule for the tree.
The route `GET api/devices/updates/org-units` applies this rule for the device editor tree.
A cache with no row starts the job and waits.
A failed start never fails a stale read.

Ruling 5: `POST api/access/org-units/refresh` starts the job and waits up to 30 seconds for its terminal execution.
The wait reads `cc.job_executions` at 250 ms and then every 1,500 ms.
One absolute deadline bounds every awaited step of the wait.
The wait starts no read after the deadline and uses no earlier duration to predict a later read.
A refused start releases its claim.
An accepted job keeps its claim after the response answers a timeout.
A reservation that lands after the deadline releases its token when no job was accepted.
A job that does not end keeps running and the route answers `network-failure`.
The response projects `network-failure` onto an existing cached hierarchy and keeps its units and timestamps.

Ruling 6: one Redis claim per type and customer holds the job ID up to 120 seconds.
A reservation returns the current claim owner in one atomic operation.
The owner records the job ID under the claim instance before it replaces the placeholder.

The placeholder stays while the instance binding is unavailable.
A joiner then times out within its deadline and starts no second job.

A joiner keeps the identity that blocked its reservation across a release and a later start.
A Refresh during a claim waits on the claimed job.
A Refresh releases the claim when the execution ends.
A timeout keeps the claim because the job is in flight.
A stale read during a claim starts no second job.
Both stale read callers return the cache before their background start finishes.

Ruling 7: a changed OrgUnit path starts one `deviceFullSync` job and one `userFullSync` job.
The follow-up job ID is a name-based UUID from the execution ID and the type.
`kestra/job-execution.yaml` runs a `ForEach` `Subflow` of `job_execution` over the follow-up IDs.
That `ForEach` `Subflow` is the form of the `If` and `Subflow` in row `orgUnitSync` of section 7.2.
The `ForEach` sets `wait: false` and `allowFailure: true`, and an empty list starts nothing.

Ruling 8: the five refresh and tree answers keep their base schemas with no new key.
The Access refresh answer `state` is `granted` after a completed job.
It is `denied` for `delegation-not-authorized` and `scope-mismatch`.
It is `unavailable` for every other failure.
The device tree answers the cached tree with `granted` while a tree exists.
An empty-cache timeout reports `network-failure` over an earlier synthetic failure.

## 8. Preview and staleness flow

The grid already follows D: a page read returns stale IDs and starts a refresh job (`api/src/app/devices/devices.service.ts:342-355`).
The previews follow the same rule after this change.

1. The person selects entities in the grid. The server records the selection in Redis (`api/src/app/entity-kit/entity-selection.ts:17-19`) [Flow].
2. The person picks an action. The API selects the job type and its workflow from the action [Flow].
3. The API builds the preview from the selection, the person's coverage, and the EntityCache. It stores nothing [A].
4. The preview answer carries counts, a digest, and a `stale` count.
5. With stale targets, the API starts a sync job for them and returns the job ID. The preview still answers with the cached values [D].
6. The client watches the `entity-batch` and `job-changed` events of that job. It then requests the preview again [D].
7. A preview page of targets reads the same inputs again. No preview row exists.
8. On confirm, the API recomputes the preview from the same inputs. A digest mismatch answers 409, and the client shows the new preview.
9. The API creates the job row and writes jobConfig.json from the selection and the EntityCache. Then it starts the workflow [A, R7, Flow].

Step 8 keeps the approval rule of `docs/portfolio/03-architecture.md:199`: changed targets or values invalidate approval.
An in-grid edit list follows the same steps, with the edit list in place of the Redis selection.

### 8.1 Lost-update guard

Today the edit preview reads each device from Google first (`api/src/app/devices/device-updates.controller.ts:140`).
That read leaves the preview [D].
No guard step runs. The last write that reaches Google wins [Answer 2, J2].

### 8.2 Engineering note, 2026-12-15

Ruling 7 sets the preview file store. A value preview writes `previews/{previewId}/summary.json` and
`previews/{previewId}/targets[N].json`.

`N` starts at 0. Each target file holds 1,000 targets in ordinal order. A category plan writes
`previews/{planId}/summary.json` only. Every file is written once and kept.

PostgreSQL holds no preview row. The category plan summary holds the creator, the frozen permission
version, the customer, and the generation. It holds the expiry from the database clock, the digest,
the counts, and the projection answer fields.

The confirm request uses these values. The API derives the job ID as a name-based UUID of the plan
ID. A repeated confirm finds that job row and answers the same receipt.

Ruling 2 sets the category job steps. The `userSchemaChange` type runs `updateApiData`,
`verifyApiData`, and `updateEntityCache` in this order. This step list adds `verifyApiData` to the
section 7.2 row. Only `updateEntityCache` calls `cc.apply_user_category_job`.

Ruling 5 sets the category read-back. `verifyApiData` reads back only an `unknown` entry. A
`name-in-use` or `category-changed` refusal runs one `schemas.list` read and passes the listing to
the cache step. A failed listing leaves the cached categories unchanged.

## 9. Live status to the client

- PostgreSQL execution, step, and batch rows are the source of status [R9].
- Each step endpoint updates its rows and raises `cc.jobs.revision` in the same transaction.
- The same transaction adds a `cc.job_publications` row. The existing relay sends `job-changed` and `entity-batch` to Redis (`api/src/app/jobs/job-service.ts:710-787`).
- `updateEntityCache` adds the changed entity IDs to that row. The grid then refetches those rows, as today.
- The Jobs page and the job page read the job, its executions, and the step and batch counts. Per-item detail comes from the batchResults files through the J17 cache.
- No new event type exists. `job-changed` and `entity-batch` keep their contracts (`libs/application-contracts/src/lib/jobs.ts:662`, `libs/application-contracts/src/lib/entity-cache.ts:110`).
- A scheduled job shows one row per execution on the job page. The approved job schedule mockup draws the layout [Q2].
- A running execution holds some entities [Answer 4, Approval]. The grid cell of such an entity shows the pending marker over the cached value. The marker comes from the jobConfig data and the batch state of each running execution. Section 13 holds its read path.

## 10. Authorization

Authorization does not change.

- A person sees own jobs. `jobs:read` or `jobs:manage` at platform or district scope sees every job of the customer (`mig/017-jobs.sql:120-131`, `api/src/app/jobs/jobs.ts:1519-1531`).
- The stream checks keep their rule (`api/src/app/events/events.controller.ts:76-78`, `api/src/app/entity-kit/entity-stream.ts:151`).
- `cc.job_visible` keeps its arguments. It still reads `cc.jobs.requested_by`.
- Job reads that read `status` and counters from `cc.jobs` today read `cc.job_executions` instead (`api/src/app/jobs/jobs.ts:1002,1018,1070`).
- Reads that join the replaced tables change their source to files: operations, attribute rows, and the import report (`api/src/app/jobs/jobs.ts:1279,1299,1401`).
- The preview and confirm apply the person's OU coverage to the selection, as today. jobConfig holds only covered targets.
- A scheduled execution runs for the schedule creator. The `begin` step revalidates the creator's grants and coverage. A failed check ends the execution with `permission-changed` (today's code, `mig/017-jobs.sql:44-48`).
- Step endpoints keep the worker dispatch token (`kestra/job-batch.yaml:30`).
- Schedules keep the current view and edit permissions. No new permission exists [Answer 5].

## 11. Audit hook

The later entity-to-job index reads jobConfig `data` for before values and results.json for applied values, both keyed by entity ID. The [Audit design](audit-technical-design.md) holds the build, and the owner signed it off on 2026-12-21 ([sign-off](../workflows/audit.md#owner-sign-off--2026-12-21)).

## 12. Decisions on the specification questions

| Q   | Question                     | Resolution                                                                                                                                     | Source             |
| --- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Q1  | Schedule ownership           | A Kestra `Schedule` trigger per scheduled job (section 6.6)                                                                                    | Ruling Q1, from B  |
| Q2  | Schedule UI                  | Mockups of the action dialog choice Run now or Schedule, and of the job page execution list, come first. The backend slices run first.         | Answer 8           |
| Q3  | Who creates schedules        | The current view and edit permissions apply. No new permission exists.                                                                         | Answer 5           |
| Q4  | Schedule types               | Daily, weekly on chosen days, and monthly on one day. Each rule has a time, a timezone, and an optional end date. No free cron text in the UI. | Answer 6           |
| Q5  | Selection of a scheduled job | The fixed list of jobConfig in v0. Smart sync comes later (gap G29). A fleet sync reads all entities. A subset sync reads its ID list.         | Answer 7           |
| Q6  | Concurrency                  | One install-wide pool, after the Kestra spike of slice 1                                                                                       | Ruling Q6, J4, J10 |
| Q7  | Lost-update guard            | No guard step. The last write wins.                                                                                                            | Answer 2, J2       |
| Q8  | Progress inside a batch      | One progress file per Google round, all kept. A device command never goes out twice.                                                           | Ruling Q8          |
| Q9  | Reconcile of an unknown item | The reconcile button creates a `deviceSync` job for that one entity. The original results stay unchanged.                                      | Ruling Q9          |
| Q10 | Command polls                | A Kestra loop inside the execution, after the spike. A scheduled poll job is the fallback.                                                     | Ruling Q10         |
| Q11 | Job detail cache J17         | Keep it. It holds no record and rebuilds from files.                                                                                           | Ruling Q11, J17    |
| Q12 | Step endpoint host           | The worker service                                                                                                                             | Answer 1           |
| Q13 | Connection checks            | Connection health, the write-access probe, school references, and the Drive picker stay inline. They are no jobs.                              | Answer 3           |
| Q14 | Export link                  | The current route serves the latest execution. An execution number serves an earlier one.                                                      | Ruling Q14         |
| Q15 | Full sync results size       | Accept it. Each success entry holds only the changed fields.                                                                                   | Ruling Q15         |
| Q16 | Prefix of the new sync types | REF                                                                                                                                            | Ruling Q16, D      |
| Q17 | Pending overlay              | `cc.device_write_overlays` leaves. The pending marker of section 9 replaces it.                                                                | Answer 4, Approval |

The engineering rulings are engineering choices, not owner decisions.

## 13. Open items

1. Schedule screens. On 2026-12-13 the owner approved the [job schedule mockup](../ui/designs/2026-12-13-job-schedule-notes.md). His answer: "all recommended".
   No approved frame draws the schedule start flow of user attribute updates. [Gap G28](../workflow-gaps.md#remaining-product-and-interaction-gaps) records it.
2. Smart sync. Answer 7 places rule-based dynamic lists after v0. [Gap G29](../workflow-gaps.md#remaining-product-and-interaction-gaps) records it.
3. Kestra spike, slice 1. Rulings Q6 and Q10 depend on it.
   It checks the `ForEach` outputs, the `Subflow` queue order, and the `LoopUntil` duration.
   It also checks the per-flow `Schedule` deploy and the `errors` branch. Q10 falls back to a scheduled poll job when the spike fails.
4. Pending marker. On 2026-12-14 the owner ruled that a pending record shows the approved [stale cell marker](../ui/designs/2026-12-12-stale-cell-marker-notes.md). Owner: "Didnt we alrady cover a pending record. It updates the "eye" icon with a refresh icon with a light yellow shimmer."
   A grid read sets the stale flag on each row that an unfinished execution holds. Slice 10c built the flag (PR #467, `api/src/app/entity-kit/entity-held.ts`).

## 14. Delivery slices

Slices, not cards. Sizes: S up to 2 days, M up to 5 days, L more than 5 days.

| #   | Slice                                                                                                                                      | Depends on      | Size | Rules          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------- | ---- | -------------- |
| 1   | Kestra spike: `ForEach` outputs, `Subflow` queue order, `LoopUntil` duration, per-flow `Schedule` deploy, `errors` branch.                 | Rulings Q6, Q10 | S    | B, R2, J10     |
| 2   | Storage: path layout, write-once files, no expiry. Remove the purge timer and the 30-day and 24-hour expiries.                             | None            | M    | R5, R6, R10    |
| 3   | Schema: `cc.jobs`, `cc.job_executions`, step, batch, and schedule tables. Drop the replaced tables in place.                               | None            | M    | R3, R4, R8, R9 |
| 4   | Step endpoint frame: `begin`, `split`, batch step contract, `updateEntityCache`, `finalize`, cancel check, revision and outbox writes.     | 2, 3            | L    | B, E, R7, R13  |
| 5   | Generic workflow template and the API start path. Retire the tick, the dispatcher, the planner, and the SQL fan-in.                        | 1, 4            | M    | R2, B          |
| 6   | Device writes on the pattern: UPD, STS, CMD, with `verifyApiData` and `pollCommands`. Stateless previews. Remove the fresh read.           | 5               | L    | A, D, E, Flow  |
| 7   | Sync jobs: selection, full device and user, `orgUnitSync`, `userSchemaSync`. Stale answers start them. Remove the inline reads.            | 5               | L    | R1, D          |
| 8   | User writes: CAT, UAT. Stateless UAT preview.                                                                                              | 5, 7            | M    | A, R5          |
| 9   | Files kinds: IMP, CHG, EXP, with the export path and link.                                                                                 | 5               | M    | F, R5, R13     |
| 10  | Job reads: Jobs page and job page from executions, J17 loads from batchResults, live events.                                               | 6               | M    | R9, R13        |
| 11  | Scheduling backend: schedule rows, per-schedule Kestra flows, routes, revalidation at `begin`.                                             | 1, 5            | M    | R4, C          |
| 12  | Schedule UI from the approved mockup.                                                                                                      | 11, mockup      | M    | R4, C          |
| 13  | Documentation: rewrite the architecture job sections and the fan-out design. Section 15 lists the parts, and their superseded notes exist. | 6               | S    | All            |

Slices 6 to 9 run in parallel after slice 5.
The owner approved the slice 12 mockup on 2026-12-13 (section 13, item 1).

## 15. Superseded designs

This design supersedes these parts where they conflict. Each document carries a note at its top. Each fan-out design part of the first table carries its own note. Slice 13 rewrote the architecture parts of the second table. Their citations name the text before the rewrite, at `3c77b1d`.

| Fan-out design part         | Superseded by                                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Section 1, the pipeline     | Sections 6 and 7                                                                                                                                            |
| Sections 2.2, 2.3, and 2.6  | Section 4. The folder path replaces the audit index.                                                                                                        |
| Section 2.5, files          | Section 5                                                                                                                                                   |
| Section 3, the planner      | The `split` step (sections 6.2 and 6.7)                                                                                                                     |
| Section 4, the dispatcher   | The Kestra `ForEach` (section 6.2). The tick retires (section 6.7).                                                                                         |
| Section 5, the Kestra flow  | Sections 6.2 and 6.3                                                                                                                                        |
| Section 6, the batch runner | The step endpoints in the worker (Answer 1). The attempt fence stays (section 4.3). Polls become `pollCommands` (Ruling Q10). Round files follow Ruling Q8. |
| Section 8, fan-in           | The `finalize` step (section 6.2)                                                                                                                           |
| Section 9, the EntityCache  | The `updateEntityCache` step (sections 6.2 and 7)                                                                                                           |
| Sections 10.2 to 10.4       | Section 9 and Ruling Q9                                                                                                                                     |
| Section 11, cancel          | Section 6.5. The cancel rules stay.                                                                                                                         |

| Architecture part                                                                                                                                                                      | Superseded by                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| The job service duties (`docs/portfolio/03-architecture.md:63-67`)                                                                                                                     | The tick retires. Kestra orchestrates (section 6.7).                                                     |
| Stored previews and frozen manifests (`docs/portfolio/03-architecture.md:185`, `docs/portfolio/03-architecture.md:190`)                                                                | Previews store nothing. jobConfig freezes the job data (sections 5.3 and 8).                             |
| Operation states in durable records (`docs/portfolio/03-architecture.md:218`)                                                                                                          | Item outcomes live in batchResults files. PostgreSQL holds execution, step, and batch state (section 4). |
| Dispatch and recovery, steps 1 to 8 (`docs/portfolio/03-architecture.md:223-230`)                                                                                                      | Step endpoints, the batch attempt fence, and Kestra retries (sections 4.3 and 6.5). No write overlay.    |
| Artifact IDs, artifact metadata, and retention removal (`docs/portfolio/03-architecture.md:318`, `docs/portfolio/03-architecture.md:329`, `docs/portfolio/03-architecture.md:337-342`) | Known paths under `{jobId}` and `{jobId}/{executionId}`. Every file stays (section 5).                   |
| Collection leases, generations, and write overlays (`docs/portfolio/03-architecture.md:375-382`, `docs/portfolio/03-architecture.md:389-392`)                                          | Sync jobs on the pattern (section 7). The pending marker replaces the overlays (section 9).              |

Sections 2.4, 7, 10.1, 12, and 14 of the fan-out design stay.
