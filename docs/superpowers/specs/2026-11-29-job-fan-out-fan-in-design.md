# Technical design addendum: job fan-out and fan-in

Status: proposed, 2026-11-29, revision 2. The owner answered the seven questions of section 14 the same day.
He authorized the build on 2026-11-29. The direction record quotes his words (section "Build authorization"). He signed off the first slice on 2026-12-04 (direction record, section "First slice sign-off").
Revision 2 corrects the findings of the first review, B01 to B12 of card `t_6564b8f8`.

Direction: [job fan-out and fan-in](../../research/job-fan-out-fan-in-direction.md), rules J1 to J18. On 2026-12-11 the [job execution technical design](../../research/job-execution-technical-design.md#15-superseded-designs) superseded this addendum where they conflict.
Repository base: `origin/main` at `a3038d3`.

This addendum replaces these parts of earlier designs:

| Earlier design                                                                                         | Replaced parts                                                                                           |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| [Device-write jobs](2026-10-16-device-write-jobs-design.md)                                            | Sections 1.4 (batches and operations), 5.1 to 5.5, 5.9, 5.10, and 6.                                     |
| [Universal job cancel](2026-10-26-job-cancel-design.md)                                                | Sections 3 and 4, for the batch level. The cancel rules and the contracts stay.                          |
| [Google batch service](2026-10-07-google-batch-service-decisions.md)                                   | The quota retry count of B10, for the callers that set the quota time limit (section 7). B5 and B8 stay. |
| `deployment/kestra/device-update.yaml`, `entity-sync.yaml`, `device-export.yaml`, `device-import.yaml` | The per-job flows, the `concurrencyLimit: 1`, and the flow-level queues.                                 |

## Conventions

- `wj §N` names a section of the device-write jobs design. `cancel §N` names a section of the job cancel design, and `cancel DN` names item N of its decision summary.
- `017`, `024`, `027`, and `029` name files in `deployment/postgres/migrations/`. Their line citations, and those of `017-jobs.sql`, hold at the repository base `a3038d3`. Card B10f later split `017-jobs.sql` into `017-jobs.sql`, `017-device-write-jobs.sql`, and `017-device-file-jobs.sql`.
- `batch:N` cites `libs/google-connection/src/lib/batch.ts`. `devices:N` cites `libs/google-connection/src/lib/devices.ts`.
- J1 to J18 name the rules of the direction record.
- Each choice names its source: a rule, an earlier owner-approved record, or "engineering choice".
- Section 13 lists every engineering choice. Section 14 records the owner decisions on the addendum.

## Decision summary

1. Every job kind uses one pipeline: plan, batch input files, dispatcher, batch runner, result files, and fan-in.
2. PostgreSQL holds the job header, the job summary, and one row per job batch. It holds no per-item record. The job detail table of section 10 is a read cache (J16, J17).
3. The job service dispatcher owns one pool of x batch slots for the install. Free slots rotate across jobs (J10, J11).
4. One Kestra execution runs one job batch. The generic flow `job_batch` passes only identities and file references (J8).
5. The batch runner publishes a new result file version before each Google round and at the end of the batch.
6. Each version publish applies its new outcomes to the EntityCache in the same transaction.
7. A quota time limit replaces the quota retry count of GoogleBatchRequest (J13, J14).
8. The last batch settlement derives the job status in its transaction. No Kestra finish task exists.
9. The job detail view loads the batch files into a temporary PostgreSQL table, and reads that table (J16, J17).
10. The admission order, the admission hold, and the single write slot leave the code for device write jobs (J1, J12).
    User jobs keep their current scheduler until their own slice (section 16).
11. The installer sets the batch concurrency. A settings page needs a design before an admin changes it (J4).
12. The first slice moves the three device write kinds: update, command, and status change.
    It also moves the import execution, which creates update jobs, and the import report, which reads them. Execute now creates one job, per the [single import job design](2026-12-03-import-single-job-design.md).
13. A batch with issued commands waits for its polls in `awaiting-devices` before the fan-in (section 6.6).
14. A device update keeps one PATCH per device. The files and the detail table hold one entry per changed field.

## 1. The pipeline

The [job execution design](../../research/job-execution-technical-design.md#6-kestra-flow-pattern) sections 6 and 7 replace this section where they conflict.

```mermaid
sequenceDiagram
  participant P as Person
  participant A as API
  participant S as Artifact store
  participant D as Dispatcher (job service)
  participant K as Kestra job_batch
  participant W as Batch runner (worker)
  participant G as Google
  participant DB as PostgreSQL
  P->>A: Confirm
  A->>S: Stage the job manifest and the batch input files
  A->>DB: Job header, job batches, publish the files, delete the preview targets
  A->>D: Job changed
  D->>DB: Reserve free slots, rotate across jobs
  D->>K: Start one execution per reserved batch
  K->>W: POST /dispatch/job-batch with references
  W->>DB: Claim the batch
  W->>S: Read the input file and the current result version
  loop Each Google round
    W->>S: Stage the next result version
    W->>DB: Publish the version, apply outcomes to the EntityCache
    W->>G: One Google batch request
  end
  W->>S: Stage the final result version
  W->>DB: Publish, settle the batch, fan-in
  D->>DB: The freed slot starts the next batch
```

## 2. Data model

### 2.1 Removed objects

Card B9 changes the first two rows in the same migration edit that switches the producers. A planner job inserts as `running`, so the old index would reject a second device job.
Card B10 removes the other objects after B9 moves every producer and consumer of device write jobs.

| Object                                                                                                 | Change                                                                                                                                                                                                           | Reason    |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| The unique running index: `017:78-80`, `024:22-24`, `027:25-28`                                        | B9: recreated for the user kinds only.                                                                                                                                                                           | J1        |
| `cc.admit_device_update_job` (`029:1410`) and the admission order index `jobs_admission` (`017:81-82`) | B9: the device kinds leave both, and the running checks count user kinds only. The user kinds keep them (`029:1422-1423`).                                                                                       | J1        |
| The `queued` and `held` paths of device write jobs                                                     | Device write jobs never enter them after B9. The status values stay for the user kinds. Since SO-2 (PR #344), each job read shows a not-started pipeline job as `queued`, and the stored status stays `running`. | J1, J12   |
| The hold key, `JOB_HOLD_SECONDS`, and the hold registry: `api/src/app/jobs/job-service.ts:11-23`       | Removed. The hold applies only to Update Device jobs.                                                                                                                                                            | J12       |
| The `backoff_*`, `hold_*`, and dispatch columns of `cc.device_update_jobs`                             | Removed. Section 2.2 holds the batch dispatch state.                                                                                                                                                             | J12       |
| `result_artifact_id` of `cc.device_update_jobs`                                                        | Removed. Section 10 reads the batch files.                                                                                                                                                                       | J16       |
| `cc.device_update_batches`, `cc.device_update_operations`, `cc.device_update_operation_fields`         | Removed.                                                                                                                                                                                                         | J7, J16   |
| `cc.job_targets` rows of write jobs                                                                    | Removed.                                                                                                                                                                                                         | J16       |
| `deployment/kestra/device-update.yaml`, its finish route, and the old worker batch path                | Removed.                                                                                                                                                                                                         | Section 5 |

AGENTS.md defers data migration. B10 edits the migrations in place, and development databases rebuild.
Cards B1 to B8 add the new objects beside the old ones. Card B9 moves the device write producers and consumers. `main` works after each card.

The user kinds keep the single write slot among themselves until their slice. This interim keeps their only current scheduler (`api/src/app/jobs/job-service.ts:319-347`).

### 2.2 `cc.job_batches`

The [job execution design](../../research/job-execution-technical-design.md#4-postgresql-model) section 4 replaces this section where they conflict. `cc.job_execution_batches` holds the batch state.

One row per job batch. Primary key `(job_id, batch)`. `job_id` references `cc.jobs(job_id) ON DELETE CASCADE`.

| Column                                                                        | Rule                                                                                                                 |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `batch`                                                                       | `integer`, from 0. Item `n` of the job belongs to batch `(n - 1) / batch_size`.                                      |
| `first_item`, `item_count`                                                    | The operation number of the first item, and the item count.                                                          |
| `input_artifact_id`                                                           | The batch input file. Not null. It never changes.                                                                    |
| `status`                                                                      | `pending`, `starting`, `running`, `awaiting-devices`, `settled`, `cancelled`, or `skipped`. Section 4.3.             |
| `attempt_id`, `attempt_count`, `execution_id`                                 | The current attempt, the number of attempts started, and its Kestra execution.                                       |
| `start_deadline_at`, `lease_expires_at`, `claimed_at`, `heartbeat_at`         | The start deadline and the lease of section 6.2. `claimed_at` resets with each new attempt.                          |
| `result_artifact_id`, `result_version`                                        | The current result version. Null and 0 before the first publish.                                                     |
| `succeeded`, `failed`, `unknown`, `skipped`, `cancelled`, `expired`, `issued` | `integer` counts from the current result version. Pending is `item_count` minus their sum.                           |
| `close_reason`                                                                | Null, `cancelled`, `interrupted`, or the job failure. Set when a batch ends without a runner (sections 4.3 and 6.5). |
| `next_poll_at`, `poll_attempt`, `poll_lease_expires_at`                       | The command poll schedule and lease of section 6.6. Null for other kinds.                                            |
| `stop_reason`                                                                 | Null, or the job failure that stopped the batch.                                                                     |
| `verify_attempt`, `verify_lease_expires_at`                                   | The read-back lease of a reconcile (section 10.4).                                                                   |
| `settled_at`, `changed_at`                                                    | The settlement time and the time of the last publish.                                                                |

A partial index on `(status) WHERE status IN ('pending','starting','running')` serves the dispatcher.
A partial index on `(next_poll_at) WHERE status = 'awaiting-devices'` serves the poll start.

### 2.3 `cc.jobs` changes

The [job execution design](../../research/job-execution-technical-design.md#4-postgresql-model) section 4 replaces this section where they conflict. `cc.job_executions` holds the status and the counts.

- The counters `succeeded`, `failed`, `unknown`, `skipped`, `cancelled`, and `expired` stay. They are the job summary of J15.
  Each publish sets them to the sums of the batch counters, in the same transaction.
- The owner example names "hasError". The API derives it as `failed + unknown > 0`. No column holds it.
- New columns: `batch_size`, `batch_count`, and `last_dispatched_at`. Section 4.2 reads the last one.
- `started_at` is the first batch claim. `finished_at` is the terminal fan-in of section 8. An `awaiting-devices` job keeps it null.
- `target_org_unit_paths` stays. Confirmation sets it, and the job visibility predicate reads it (wj §1.2).

### 2.4 Settings

`cc.job_settings_revisions` follows the pattern of `cc.customer_settings_revisions` (`009-customer-settings.sql:12-22`).
Each save adds one revision with the actor and the time. The newest revision is the effective value.

| Setting                 | Default                    | Bounds      | Source                                             |
| ----------------------- | -------------------------- | ----------- | -------------------------------------------------- |
| `batchConcurrency`      | The installer value (12.1) | 1 to 64     | J4                                                 |
| `jobBatchSize`          | `device-write`: 500        | 1 to 1,000  | J3. The owner example uses 500.                    |
| `googleBatchLimit`      | `device`: 250              | 1 to 250    | J5. B5 caps the batch service at 250 (`batch:87`). |
| `quotaTimeLimitSeconds` | 900                        | 60 to 3,600 | J13. The owner proposed 15 minutes.                |
| `quotaMaxWaitSeconds`   | 60                         | 1 to 300    | J13. The current maximum delay (`batch:92`).       |

- Without a saved revision, the job service reads the installer value from its environment.
- A changed `batchConcurrency` applies at the next dispatcher pass. Running batches continue.
- A changed `jobBatchSize` applies to jobs confirmed after the change. Each job stores its `batch_size`.
- The other settings apply to batch attempts claimed after the change. The claim returns them.

### 2.5 Files

The [job execution design](../../research/job-execution-technical-design.md#5-storage-layout-and-file-contracts) section 5 replaces this section where they conflict.

All files use `cc.artifacts` (`001-foundation.sql:1-17`) and the storage service (`api/src/app/storage/storage.service.ts`).
The common interface has no append and no rename (`docs/portfolio/03-architecture.md:331`). Every version is a new artifact.

| File                 | Content                                                                                                                                                                                  | Writer                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Job manifest         | The action, the action version, the changes in contract order (field, mode, value), the requester, the confirmer, the digest, the batch size, and the input artifact IDs in batch order. | API, at confirm                   |
| Batch input file     | `schemaVersion`, `jobId`, `batch`, and `items`. Each item holds the operation number, the entity ID, the serial number, the OrgUnit path, and `fields` (below).                          | API, at confirm                   |
| Batch result version | `schemaVersion`, `jobId`, `batch`, `attemptId`, `version`, `sending`, and `items`. Sections 6.3 and 6.6.                                                                                 | Batch runner, poll, closing write |

- Each file is one JSON document. A batch of 1,000 items stays below about 1 MB.
- An update item holds `fields`: one entry per changed field in contract order, with `field`, `baselineValue`, and `requestedValue`.
  The contract order is `DEVICE_UPDATE_FIELD_ORDER` (`libs/application-contracts/src/lib/devices.ts:402`). A command or status item holds an empty `fields` list.
  A status item holds `baselineValue` and `requestedValue` at the item level, as today's operation columns do (`017-jobs.sql:4579-4587`).
- A result item holds one outcome per operation: one PATCH or one command. It holds `outcome`, `reason`, `googleStatus`, `googleReason`, the retry counts, `observedAt`, and `verifiedBy`.
  Its `fields` list holds the observed value of each field. A command item adds `commandId`, `commandState`, `commandExpiresAt`, `commandExecutedAt`, `pollAfter`, and `pollDeadlineAt`.
- The outcome set is the set of today's operations (`017-jobs.sql:268`): `pending`, `issued`, `succeeded`, `failed`, `unknown`, `skipped`, `expired`, and `cancelled`.
- The job manifest keeps the evidence role of wj §5.9.
- A round version is transport. It gets `retention_until` 24 hours after its replacement, and the purge removes it.
- A final version and a reconcile version are audit details (J18). They keep a null `retention_until`.
- The job manifest and the input files also keep a null `retention_until`. The data-safety work defines retention later.

### 2.6 The audit index

The [job execution design](../../research/job-execution-technical-design.md#4-postgresql-model) section 4 replaces this section where they conflict. The folder path replaces the audit index.

J18: entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes the file locations.

No job audit table exists today. `cc.security_events` (`002-application-auth.sql:15-24`) records security and administration events.
Migration 017 widens its event check to job cancel requests and import executions (`017-jobs.sql:1813-1823`). It records events, not file locations.

`cc.job_audit_files` is append-only. One row per audit file. Primary key `(job_id, artifact_id)`.

| Column                    | Rule                                                                   |
| ------------------------- | ---------------------------------------------------------------------- |
| `job_id`                  | References `cc.jobs(job_id)`.                                          |
| `role`                    | `manifest`, `batch-input`, `batch-result`, or `reconcile-result`.      |
| `batch`, `result_version` | The batch and the version. Null for the manifest.                      |
| `artifact_id`             | References `cc.artifacts(id)`. The artifact row resolves the location. |
| `recorded_at`             | `clock_timestamp()` of the transaction that published the file.        |

- The confirm transaction adds the manifest and input rows. The final publish adds the `batch-result` row.
- A reconcile publish adds a `reconcile-result` row. The earlier row stays.
- Round versions get no row. A row never holds item data. A job of 200 batches therefore adds about 400 rows.
- The application role inserts rows and never updates or deletes them (`docs/portfolio/03-architecture.md:471`).

## 3. The planner

The [job execution design](../../research/job-execution-technical-design.md#62-generic-workflow-shape) sections 6.2 and 6.7 replace this section where they conflict. The `split` step replaces the planner.

The planner is a service that the confirm path calls inside its transaction. Card B3 builds it, and card B9 connects the confirm routes and the import execution to it.

1. It reads the eligible preview targets in ordinal order, with their field rows, and splits them into batches of `jobBatchSize`.
2. It stages one input file per batch, then the job manifest. A storage failure fails the confirmation (`docs/portfolio/03-architecture.md:259`).
3. It inserts the job header with status `running` and one `pending` row per batch. It publishes every staged file and adds the audit index rows.
4. The caller then runs `cc.drop_confirmed_preview_targets(p_previews)` as the last statement of its transaction. The preview header keeps its counts.
5. After the commit, the API sends `job-changed` to the job service. The dispatcher runs at once (section 4).

- The operation number of an item is its rank among the eligible targets, from 1. Today's confirmation numbers operations the same way (`017-jobs.sql:4581`).
- The import execution confirms its previews and links its changes in one transaction (`api/src/app/devices/device-import-execute.ts:569-588`).
  Its link reads the eligible preview targets (`017-jobs.sql:2153-2188`). B9 therefore runs the link before step 4, and links each change to the job and the operation number. Since IMP-2 the import execution plans one import job. The link ranks every preview into it ([single import job design](2026-12-03-import-single-job-design.md), section 10).
- A rolled-back transaction leaves staged files. `discardStaged` removes them, as the import path does.
- The preview target rows exist only before confirmation (owner decision 2, section 14).
- Card B3 measures the planning time for 100,000 targets, the cap of wj §1.2. The budget is 5 seconds at p95.

## 4. The dispatcher

The [job execution design](../../research/job-execution-technical-design.md#62-generic-workflow-shape) section 6.2 replaces this section where they conflict. The Kestra `ForEach` replaces the dispatcher.

### 4.1 Where it runs

The job service runs the dispatcher. It already runs a five-second tick (`api/src/app/jobs/job-service.ts:13`).
The dispatcher runs on each tick, on each `job-changed` event, and after each settings save.

### 4.2 One pass

`cc.reserve_job_batches(p_customer)` runs in one transaction under a transaction advisory lock:

1. It computes `free` as `batchConcurrency` minus the batches in `starting` or `running`.
2. It repeats `free` times. Each step picks the next job from the running jobs with a `pending` batch and no cancel request.
   The order is: fewest active batches, then oldest `last_dispatched_at` (null first), then `created_at`, then `display_id`.
3. It reserves the lowest `pending` batch of that job. The batch becomes `starting` with a new `attempt_id`.
   `attempt_count` increases by 1, and `start_deadline_at` is 120 seconds ahead. The job gets `last_dispatched_at`.
4. It returns the reserved batches.

After the commit, the job service starts one Kestra execution per reserved batch and records `execution_id`.

- J10: a new job has no active batch and a null `last_dispatched_at`. It therefore takes the next free slot.
- J11: each settlement sends `job-changed`. The freed slot starts the next batch at once, and the tick covers a lost event.
- J1: no rule compares two jobs by kind, size, or target. Two jobs with the same item both run (J2).

### 4.3 Batch states

A stop is a failed revalidation (wj §5.6). The close outcome is `cancelled` for a cancel, and `skipped` with the job failure for a stop.

| From               | To                 | Trigger                                                                                                       | Source            |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------- | ----------------- |
| `pending`          | `starting`         | Dispatcher reservation                                                                                        | J10, J11          |
| `starting`         | `running`          | Worker claim (section 6.1)                                                                                    | wj §5.3           |
| `starting`         | `pending`          | Start deadline passed, fewer than 3 attempts, no cancel request, no stop                                      | wj §5.3           |
| `starting`         | `skipped`          | Start deadline passed at 3 attempts, without a version. Failure `orchestration-unavailable`.                  | wj §5.3           |
| `starting`         | `cancelled`        | Cancel request, without a version. The cancel transaction fences the attempt (section 11).                    | cancel D2         |
| `starting`         | `skipped`          | Stop, without a version                                                                                       | wj §5.6           |
| `running`          | `settled`          | Final publish with no `issued` item (section 6.3)                                                             | Direction         |
| `running`          | `awaiting-devices` | Final publish with an `issued` item (section 6.6)                                                             | Command design §4 |
| `running`          | `pending`          | Lease plus 30 seconds of grace passed, fewer than 3 attempts, no cancel request, no stop. Or a graceful stop. | wj §5.3, §5.4     |
| `running`          | `cancelled`        | Lease plus grace passed, without a version, cancel request. The attempt is fenced.                            | cancel D2         |
| `running`          | `skipped`          | Lease plus grace passed, without a version, at 3 attempts or with a stop. The attempt is fenced.              | wj §5.3, §5.6     |
| `pending`          | `cancelled`        | Cancel request, without a version                                                                             | cancel D2         |
| `pending`          | `skipped`          | Stop, without a version                                                                                       | wj §5.6           |
| `awaiting-devices` | `settled`          | A poll publish that leaves no `issued` item (section 6.6)                                                     | Command design §4 |
| any open state     | closing write      | See below                                                                                                     | Section 6.5       |

A closing write ends a batch that holds a version and has no runner (section 6.5). It runs in these cases:

- A `pending` or `starting` batch with a version receives a cancel request or a stop. The transaction sets `close_reason`.
- A `running` batch with a version loses its lease at 3 attempts.
- A `running` batch with a version loses its lease while the job holds a cancel request or a stop.
- A `starting` batch with a version passes its start deadline at 3 attempts.

A claim that answers `stopped` (section 6.1) applies the same rows: no version gives `cancelled` or `skipped`, and a version gives a closing write.
A `pending` batch that returns from `running` keeps its result version. The next attempt resumes from it.

A batch without a version sent nothing, because the `onSend` publish precedes each round (section 6.3). Its direct end therefore needs no file.
Each direct end clears `attempt_id`, so a late claim or publish of the old attempt answers `superseded`. It sets `close_reason` and runs the fan-in of section 8.

## 5. The Kestra flow

The [job execution design](../../research/job-execution-technical-design.md#62-generic-workflow-shape) sections 6.2 and 6.3 replace this section where they conflict.

Card B4 adds the flow file `deployment/kestra/job-batch.yaml`. The flow has one task. It posts to the worker `/dispatch/job-batch`.

| Input             | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `customerId`      | The customer.                                                    |
| `jobId`, `kind`   | The job and its kind.                                            |
| `batch`           | The batch number.                                                |
| `attemptId`       | The attempt that the dispatcher reserved.                        |
| `inputArtifactId` | The batch input file. The worker compares it with the batch row. |
| `correlationId`   | The job correlation ID.                                          |

- The request keeps the timeout, the retry, and the dispatch secret of `deployment/kestra/device-update.yaml:25-52`.
- The flow sets no flow-level concurrency and no `ForEach`. The dispatcher counts the slots.
- The flow has no finish task and no `errors` task. A failed execution leaves the batch to the deadline or the lease.
- The reconcile flow `device-update-reconcile.yaml` stays. Section 10.4 changes its inputs.
- Card P1 verifies that the Kestra `Request` task holds a Kestra worker thread while it waits.
  The installer then sets the Kestra worker threads to at least `batchConcurrency` plus 4.

## 6. The batch runner

The [job execution design](../../research/job-execution-technical-design.md#62-generic-workflow-shape) section 6.2 replaces this section where they conflict. Step endpoints in the worker service replace the batch runner. The attempt fence stays.

### 6.1 Claim

`cc.claim_job_batch(p_customer, p_job, p_batch, p_attempt, p_execution)` locks the job row and the batch row.
It answers one result, as wj §5.4 defines for the batch level:

| Result       | Condition                                                 | Worker action             |
| ------------ | --------------------------------------------------------- | ------------------------- |
| `superseded` | The attempt is not current, or the job is terminal.       | Answer 200. Send nothing. |
| `stopped`    | Revalidation failed (wj §5.6) or a cancel request exists. | Answer 200. Send nothing. |
| `busy`       | Another attempt holds a live lease.                       | Poll, as wj §5.4 defines. |
| `claimed`    | The attempt owns the batch.                               | Run the batch.            |
| `done`       | The batch is settled.                                     | Answer 200. Send nothing. |

A `claimed` answer returns the input artifact ID and the current result version.
It also returns the credential envelope and the settings of section 2.4.
A `stopped` answer ends the batch by the rows of section 4.3. A batch without a version needs no file write (section 10.2).
A failed revalidation also sets the job failure. Every other open batch of the job then ends by the same rows.

### 6.2 Lease

The lease rules of wj §5.4 stay at the batch level. The lease lasts 180 seconds, with a renewal every 30 seconds.
The local watchdog stays at 150 seconds.
A renewal also returns the cancel request. A running batch therefore stops within 30 seconds of a cancel (cancel D3).

### 6.3 Result versions

The runner reads the input file and the current result version. Then it builds the item states.

- An item with a terminal outcome or an `issued` outcome in the version stays as it is. The runner never sends an `issued` command again.
- An item in the `sending` list of the version was in flight when an earlier attempt ended. It is `unknown` with reason `interrupted`.
  The runner reads back an update or status item first, with the read-back of wj §5.7.
  A command item stays `unknown` and is never sent again (`2026-10-21-device-command-jobs-design.md:205-206`).
- Every other item goes to GoogleBatchRequest.

The runner calls GoogleBatchRequest with `batchSize` set to `googleBatchLimit`. The call keeps one request in flight (B5).
The `onSend` hook receives the request IDs before each multipart request (`batch:142`, `batch:681`). In that hook, the runner publishes a version:

1. It stages a version with every item outcome so far and the request IDs of the next round in `sending`.
2. `cc.publish_job_batch_version` checks the attempt, the live lease, and `result_version` plus 1.
   It updates the batch counters and the job counters and applies the new outcomes to the EntityCache (section 9).
   It records the change through `cc.record_job_change` and adds the publication row of wj §3.6.
3. A rejected publish aborts the call through its signal. The round then sends nothing (`docs/portfolio/03-architecture.md:225-226`).
4. A publish that finds a cancel request also aborts the call. The unsent items become `cancelled`.

At the end, the runner reads back the new `unknown` update and status items (wj §5.7). Command items get no read-back.
The `issued` items wait for their polls, which start after the final publish (section 6.6).
Then it publishes the final version with an empty `sending` list.
That publish sets the batch to `settled`, or to `awaiting-devices` with an `issued` item (section 6.6). Then it runs the fan-in of section 8.

A runner that reads a cancel request or a stop at a publish or a renewal stops sending. Its final version keeps each resolved outcome and each `issued` item.
It gives each unsent item the close outcome.

- J7: the files carry every item. PostgreSQL receives only counters and file references.
- A worker loss leaves at most one round in `sending`. The other unresolved items return to the queue of the next attempt.
- One round sends at most 250 items. The write cost is one file and one transaction per round.

### 6.4 Graceful stop

The runner stops a batch at 55 minutes of wall time, below the one-hour request timeout of the flow.
It publishes the version, releases the lease, and sets the batch to `pending`. The stop uses no attempt of the limit of 3.
The next dispatcher pass starts the batch again. The new attempt resumes from that version. This is an engineering choice.

### 6.5 The closing write

The job service runs a closing write on its tick for each batch that section 4.3 sends to it. It stages and publishes a final version:

1. Each terminal outcome and each `issued` item stays as the current version holds it.
2. Each item in `sending` becomes `unknown` with reason `interrupted`.
3. Each other unresolved item takes the close outcome: `cancelled`, `skipped` with the job failure, or `skipped` with reason `interrupted` at the attempt limit.
4. The batch becomes `awaiting-devices` with an `issued` item, and `settled` otherwise. The fan-in of section 8 runs.

- The publish checks that no attempt holds a live lease, and it checks `result_version` plus 1.
- After a closing write with `unknown` update items, the job service starts the reconcile flow for the batch, as wj §5.10 does. Command items get no reconcile (command design §4, step 11).

### 6.6 Command polls

The command lifecycle of the command design §4 stays. Its per-operation state moves into the result file, and its schedule moves to the batch row.

1. **Issue settlement.** In the final publish, an accepted command becomes `issued` with `commandId` and `commandState` `pending-delivery`.
   `pollAfter` is the settlement time plus 15 seconds. `pollDeadlineAt` is the issue time plus 30 days for Wipe user data and Powerwash (ruling 2, `docs/workflows/wipe-powerwash-deprovision.md:88`). It is the issue time plus 7 days for Reboot (command design §4, step 3).
2. **Batch.** A batch with an `issued` item becomes `awaiting-devices`. It frees its slot. `next_poll_at` is the earliest `pollAfter` of its `issued` items.
3. **Job.** With no batch `pending`, `starting`, or `running`, and one batch `awaiting-devices`, the job takes `awaiting-devices`. `finished_at` stays null (`017-jobs.sql:3404-3411`).
4. **Poll start.** Each job service tick selects at most 10 `awaiting-devices` batches with a due `next_poll_at` and no live poll lease.
   It sets a 10-minute poll lease and a new `poll_attempt`, and starts the flow `device_command_poll` with the job, the batch, and the attempt.
5. **Poll run.** The worker reads the current version and sends a GET part for each due `issued` item through GoogleBatchRequest.
   It applies the schedule, the expiry, and the settlement table of command design §4, steps 7 to 9, to each item in the file.
6. **Poll publish.** `cc.publish_job_batch_version` requires the batch in `awaiting-devices`, the current `poll_attempt`, a live poll lease, and `result_version` plus 1.
   It recomputes the counters and `next_poll_at`. The issue runner settled before the batch entered `awaiting-devices`, so a poll never overlaps a runner.
7. **Completion.** A poll publish that leaves no `issued` item settles the batch. The fan-in of section 8 then derives the terminal status (`017-jobs.sql:3521-3534`).

- Polls run outside the batch slots, as today. A poll holds at most 250 GET parts and ends.
- A cancel or a stop leaves `issued` items to their polls, because Google holds the commands (command design §4, step 12).

## 7. GoogleBatchRequest

The change is additive. The shared options keep `maxQuotaRetries` (`batch:74-100`), and the callers of today keep it:
`libs/google-connection/src/lib/devices.ts:563-569`, `libs/google-connection/src/lib/users.ts:320-327`, and `worker/src/entity-sync.ts:164-174`.

| Change                                                                                                                               | Source         |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| New optional option `quotaTimeLimitMs`. When a caller sets it, the stall clock replaces `maxQuotaRetries` for that call.             | J13            |
| Without `quotaTimeLimitMs`, a call keeps the retry count of today (`batch:93`, `batch:894-897`).                                     | Section 16     |
| The quota stall clock starts at a quota answer when no clock runs. A resolved request stops the clock.                               | J13, "stalled" |
| When the next quota retry falls after the clock start plus the limit, every unresolved request of the call fails.                    | J14            |
| Such a failure has kind `quota` and reason `quota-time-limit`.                                                                       | J14            |
| With the limit set, a hinted wait is `min(Retry-After, quotaMaxWaitSeconds)` plus a jitter from 0 to 10 percent of it.               | J13            |
| An unhinted wait keeps the full-jitter backoff with the ceiling `quotaMaxWaitSeconds` (`batch:454-465`).                             | J13, B10       |
| The transient retry count of B10 and the unsafe POST rule of B8 stay (`batch:898-902`).                                              | B8, B10        |
| The batch runner sets the limit for each call, the command issue included. A quota answer means that Google did not accept the call. | J6             |

- A resolved request is a success or a final failure. A quota answer resolves nothing.
- The clock covers the whole call, so one batch attempt has one clock.
- The command reader of today keeps `maxQuotaRetries: 0` (`devices:891`) until B10 removes the old write path.
- `maxQuotaRetries` leaves the shared options when its last caller moves, in a later slice (section 15).
- The jitter spreads parallel batches that receive the same `Retry-After`. The 10 percent is an engineering choice.
- The job detail view shows the reason `quota-time-limit` as a failure. The owner example text is "unable to update, try again later".
  The exact text needs owner wording approval.

## 8. Fan-in

The [job execution design](../../research/job-execution-technical-design.md#62-generic-workflow-shape) section 6.2 replaces this section where they conflict. The `finalize` step replaces the fan-in.

Each transaction that ends a batch runs the fan-in: a final publish, a poll publish, a closing write, and the `cancelled` and `skipped` rows of section 4.3.

1. The job counters become the sums of the batch counters.
2. With a batch `pending`, `starting`, or `running`, the job stays `running`.
3. Otherwise, with a batch `awaiting-devices`, the job takes `awaiting-devices` (section 6.6).
4. Otherwise the terminal rule derives the status: the rule of the command design §1, which counts `expired` beside `failed`, and the cancel rule of cancel D4. `cancelled` wins over `needs-review`.
5. A terminal status sets `finished_at`. `cc.record_job_change` records each status change.

- A read-back settlement on a terminal job derives the status again by the same rule (wj §5.10).
- No Kestra task finishes a job. A failed execution cannot leave the job open, because the rows of section 4.3 end every batch.

## 9. The EntityCache

The [job execution design](../../research/job-execution-technical-design.md#7-job-types) sections 6.2 and 7 replace this section where they conflict. The `updateEntityCache` steps apply the outcomes.

- Each version publish applies its new outcomes to the EntityCache in the same transaction.
  The device row, the overlay, and the soft delete keep the rules of wj §5.8 and §5.11.
- The live grid path stays: the publication row, the Redis relay, and the server-sent events (wj §3).
  That path carries entity IDs, not job item data.
- The EntityCache holds entity state in PostgreSQL. The job and audit details live in the files (owner decision 3, J18).
- J2: a read-back compares the device with the requested value of its own job. A later job's value gives `failed` with `value-differs` (wj §5.7).

## 10. Job reads

### 10.1 The job detail table

Owner direction, 2026-11-29, verbatim:

<!-- prettier-ignore -->
> #2 When job  details are loaded we can put them in a temporary postgress table.

The direction record names it J17. The batch files stay the record. The table is a read cache that the files rebuild.

`cc.job_detail_items` is an `UNLOGGED` table. Primary key `(job_id, operation_number, field_position)`.
An update operation has one row per changed field, at the contract-order position of its field. A command or status operation has one row at position 0.

| Column                                                | Source                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `job_id`, `operation_number`, `batch`                 | The batch input file.                                                                                    |
| `entity_id`, `serial_number`, `org_unit_path`         | The batch input file.                                                                                    |
| `field`, `baseline_value`, `requested_value`          | The `fields` entry of the batch input file. A status row takes the item-level values and a null `field`. |
| `outcome`, `reason`, `google_status`, `google_reason` | The current result version, or the batch status (below).                                                 |
| `observed_value`, `observed_at`, `updated_at`         | The current result version. Every row of one operation carries the outcome of its one PATCH.             |
| `command_id`, `command_state`, `command_expires_at`   | The current result version. Null for an update or status row.                                            |

- An index on `(job_id, outcome, updated_at DESC, operation_number, field_position)` serves the attention filter and the samples.
- `cc.job_detail_loads(job_id, batch)` holds the loaded `result_version` and batch `status`, and `loaded_at`.
- `cc.job_detail_reads(job_id)` holds `last_read_at`.
- A PostgreSQL `TEMPORARY` table lives in one session. The API pool gives each request any session, so a session table fails.
  An `UNLOGGED` table is shared, skips the write-ahead log, and empties after a crash. A crash therefore costs one reload.

### 10.2 Load and refresh

The [job execution design](../../research/job-execution-technical-design.md#9-live-status-to-the-client) section 9 and ruling Q9 replace sections 10.2 to 10.4 where they conflict.

Every job detail read runs the loader first: the detail, the operations page, and the latest activity.

1. The loader takes a transaction advisory lock for the job. Two readers of one job therefore load it once.
2. It compares `result_version` and `status` of each `cc.job_batches` row with `cc.job_detail_loads`.
3. For each changed batch, it reads the current result version, or the input file without a version.
   It deletes the rows of that batch and inserts the new rows. It updates the load row.
4. It sets `last_read_at` and commits.

- An item without an outcome reads `pending`. In a `cancelled` or `skipped` batch without a version, every item reads that outcome, with `close_reason` as its reason.
  A batch with a version always ends with a final publish or a closing write. Its file then holds every outcome.
- A running job reloads only the batches that published since the last read.
- A reconcile publishes a new version. The next read reloads that batch.
- The job service tick deletes the rows of each job with a `last_read_at` older than 30 minutes.
- Only the loader writes this table. No outcome enters PostgreSQL in another way (O5).

### 10.3 Job reads from the table

- `GET /api/jobs/:displayId` reads the header and the batch counters. Pending is `target_count` minus the counted outcomes.
- `GET /api/jobs/:displayId/operations` keeps its query, its page limit of 1,000, and its cursor `<number>:<position>` (`api/src/app/jobs/jobs.ts:591`).
  It pages by operation number, then field position, as today (`api/src/app/jobs/jobs.ts:1233-1252`). `attention=true` selects `failed`, `unknown`, and `expired`.
- The import report reads the outcome of each linked change from the table by job and operation number (`api/src/app/devices/device-imports.ts:205-225`). Since IMP-2 one import job holds every linked change.
- The latest activity samples of wj §2.5 come from the table with the same order and limits.
- The `waiting` section of the activity read (wj §2.5) lists running jobs with a null `started_at` (owner decision 1).
  `started_at` is the first batch claim (section 2.3). The order is `created_at`, then `display_id`. `shownStatus` sets `queued` for a not-started pipeline job on the Jobs grid and the job page, and `PIPELINE_QUEUED_SQL` gives the status filter the same rule (SO-2, PR #344).
- Card B6 builds these reads as services beside today's reads. Card B9 switches the routes to them for device write jobs.
  The user kinds keep their current reads (`api/src/app/jobs/jobs.ts:1624-1647` for the waiting list) until their slice.
- Card B6 measures the first load of a 100,000-item job. The budget is 3 seconds at p95.

### 10.4 Reconcile

- `POST /api/jobs/:displayId/operations/:operationNumber/reconcile` keeps its contract (wj §2.6).
- The API finds the batch from the operation number. The batch must be `settled`, and the item must be `unknown` in its version.
- `cc.claim_job_batch_verification` takes the batch read-back lease for 120 seconds. One reconcile runs per batch at a time.
- The reconcile flow gets `jobId`, `batch`, `operationNumber`, and `verifyAttempt`. The worker reads the device with GET.
- The worker publishes a new version with the settled item. Section 8 derives the status again.
- A command operation answers 409 `reconcile-unsupported`, as today (command design §4, step 11).

## 11. Cancel

The [job execution design](../../research/job-execution-technical-design.md#65-retries-concurrency-cancel) section 6.5 replaces this section where they conflict. The cancel rules of this section stay.

The cancel request columns of `cc.jobs` and the route of cancel D2 stay. Only never-sent items take the outcome `cancelled`.

- The cancel transaction ends each `pending` batch without a version as `cancelled`, with its `cancelled` count set to `item_count`.
- It ends each `starting` batch without a version as `cancelled`, and clears its `attempt_id`. A later claim of that attempt answers `superseded`.
- It sets `close_reason` on each `pending` or `starting` batch with a version. The job service then runs the closing write (section 6.5).
- A `running` batch reads the request at its next publish or renewal (section 6.2). Its final version gives the unsent items `cancelled`.
- A lost runner of a job with a cancel request never returns to `pending`. With a version it gets the closing write. Without one it ends `cancelled` (section 4.3).
- An `awaiting-devices` batch keeps its polls (cancel D5).
- The dispatcher reserves no batch of a job with a cancel request.
- A job whose batches are all `pending` or `starting` without a version sent nothing. It ends in the cancel transaction, because every batch ends there and the fan-in runs (cancel D2).
- A claimed `running` batch can also have sent nothing. It ends at its next publish or renewal, or after the lease plus grace (section 4.3).

A stop follows the same rules, with `skipped` and the job failure in place of `cancelled`.

## 12. Installer and settings page

### 12.1 The installer value

The installer computes `batchConcurrency` from the worker resources (`deployment/profiles/all-docker/render.mjs:50-58`):

`max(2, min(floor((memoryLimitMiB - 256) / 32), floor(cpuLimitMillis * 8 / 1000), 32))`

- The all-Docker default is 500 millicores and 512 MiB. The formula gives 4.
  The ID-list refresh runs 4 batches at once today (`deployment/kestra/entity-sync.yaml:20`).
- Card P1 measures the memory and the CPU of one batch runner. The card corrects the formula from that measurement.
- The installer writes the value to the job service environment. It also sets the Kestra worker threads (section 5).

### 12.2 The settings page

J4 requires that an admin changes the value in settings.
The design map lists no job settings frame (`docs/portfolio/prototype-map.md:29-30`).
UI-11 places platform settings in the settings area, with one page for each concern (`docs/ui/rules.md:154-166`).

Owner decision 5: a "Job settings" page in the settings area. A mockup comes before the build (AGENTS.md).
Card M1 designs the page with the settings of section 2.4. Until the page exists, the installer value applies.
The [notes](../../ui/designs/2026-11-30-job-settings-notes.md) of the [Job settings mockup](../../ui/designs/2026-11-30-job-settings.html) record the pre-approval and the answers of 2026-11-30. The owner chose a flat navigation entry, job settings read and manage permissions, and a `Use installer value` action.

## 13. Engineering choices

| Choice                                                                | Reason                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| The job service runs the dispatcher.                                  | It owns the tick, the Kestra starts, and the recovery today.          |
| One Kestra execution per job batch.                                   | One per-job flow cannot share a pool across jobs (J10).               |
| A result version before each Google round.                            | A worker loss then leaves at most one round in doubt.                 |
| The 120-second start deadline, the 3 attempts, and the lease timings. | wj §5.3 and §5.4 set them. This addendum keeps them.                  |
| The 55-minute graceful stop.                                          | The flow request timeout is one hour.                                 |
| The 10 percent jitter on hinted waits.                                | Parallel batches with one `Retry-After` resume at different times.    |
| The `jobBatchSize` bound of 1,000.                                    | One page of the job detail is 1,000 items. One file stays below 1 MB. |
| An `UNLOGGED` table for J17.                                          | A session table fails with a connection pool (section 10.1).          |
| The 30-minute expiry of the detail table.                             | It bounds the table to the jobs that people read.                     |
| The 3-second budget for a first load of 100,000 items.                | The job detail stays interactive.                                     |
| The installer formula.                                                | It reproduces today's refresh concurrency. Card P1 measures it.       |
| The 5-second confirm budget for 100,000 targets.                      | The confirm request stays interactive.                                |
| The closing write runs in the job service.                            | The job service owns the recovery tick and the storage service.       |
| Command polls run outside the batch slots.                            | A poll is a short read. Today's polls run outside admission.          |
| The field position key of the detail table.                           | Today's operations page pages by operation number and field position. |

## 14. Owner decisions on the addendum

The owner answered on 2026-11-29. The direction record quotes his full answer and each question (section "Owner decisions on the addendum").
His answer to question 3 adds rule J18, verbatim:

<!-- prettier-ignore -->
> 3) A. I just dont want per row job details in postgress that will blow up fast. We just have an index in the audit table to the file location. All entity records live in postgress. Its just audit details that stay if files.

His earlier message on the job detail table stands (J17, section 10.1).

| No. | Question                   | Decision                                                                                             | Where  |
| --- | -------------------------- | ---------------------------------------------------------------------------------------------------- | ------ |
| 1   | The Waiting section        | A job shows in Waiting while no batch of it has started.                                             | 10.3   |
| 2   | The preview targets        | They stay in PostgreSQL until confirmation. The confirm transaction deletes them.                    | 3      |
| 3   | The EntityCache boundary   | Entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes them. | 2.6, 9 |
| 4   | The quota time limit clock | The clock measures a stall. Any resolved request stops it.                                           | 7      |
| 5   | The settings page          | A "Job settings" page in the settings area, with a mockup before the build.                          | 12.2   |
| 6   | The first slice            | Update, command, and status jobs move together.                                                      | 16     |
| 7   | The defaults               | Job batch size 500 and Google batch limit 250 for device writes.                                     | 2.4    |

## 15. Later slices

| Kind                    | Today                                                                                                                            | In the pipeline                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| ID-list refresh (`REF`) | `entity-sync.yaml` queues executions and runs 4 batches. `cc.job_targets` holds the targets.                                     | Input files of IDs. The result applies the refresh store (`worker/src/entity-sync.ts`).                                      |
| Full sync (`REF`)       | `device-sync.yaml`, `user-sync.yaml`. One list stream.                                                                           | One batch per job. It takes one slot. No flow queue.                                                                         |
| Export (`EXP`)          | `device-export.yaml` queues executions. `cc.device_export_targets` holds the targets.                                            | One batch. The targets move to the input file.                                                                               |
| Import (`IMP`)          | `device-import.yaml` queues executions. Change, rejection, and warning rows sit in PostgreSQL.                                   | B9 moves the execution link and the report. Validation moves to files in a later slice. IMP-2 runs the execution as one job. |
| User value jobs         | One task sends every envelope in sequence (`user-attribute-update.yaml:17-20`). The admission of `029:1422-1423` schedules them. | Input files of envelopes and user batches. Their slice removes their admission.                                              |
| User schema change      | One call.                                                                                                                        | One batch.                                                                                                                   |

Each later slice adds its own design section before its build.

## 16. Card plan

Cards B1 to B8 add the pipeline beside the current write path. The current path keeps running and its tests stay green.
Card B9 switches every producer and consumer of device write jobs. Card B10 removes the old device write objects.
This follows the add and switch rule for a shared mechanism that `main` still uses.

| Card  | Profile  | Content                                                                                                                                                                                                                                                                                               | After        |
| ----- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| P1    | platform | Kestra checks: one execution per batch, the worker thread use of `Request`, and 200 executions for one job. The batch runner measurement of 12.1.                                                                                                                                                     | Docs merge   |
| B1    | backend  | Schema of sections 2.2 to 2.6 beside the old objects, with `awaiting-devices`, the poll columns, and `close_reason`. `cc.reserve_job_batches`, `cc.claim_job_batch`, `cc.publish_job_batch_version`, and the fan-in of section 8.                                                                     | Docs merge   |
| B2    | backend  | GoogleBatchRequest: the additive option of section 7, with fake-clock tests of the stall clock and the jitter. Today's callers stay unchanged.                                                                                                                                                        | Docs merge   |
| B3    | backend  | Planner and files: sections 2.5 and 3, as a service that tests call, with field collections and `cc.drop_confirmed_preview_targets`. The planning time of section 3.                                                                                                                                  | B1           |
| B4    | backend  | Dispatcher in the job service, the `job_batch` flow, the recovery of section 4.3, and the closing write of section 6.5. It reserves only jobs that the planner created.                                                                                                                               | B3           |
| B5    | backend  | Batch runner for the update, command, and status kinds: sections 6.1 to 6.4. The command poll of section 6.6. The publish cost per round on the mock stack.                                                                                                                                           | B2, B4       |
| B6    | backend  | The job detail table, the loader, and the reads of section 10 as services. Reconcile and cancel of sections 10.4 and 11. No route switch. The first-load time of section 10.3.                                                                                                                        | B5           |
| B7    | platform | Installer value and Kestra threads: section 12.1.                                                                                                                                                                                                                                                     | P1, B4       |
| M1    | mockup   | Mockup of the "Job settings" page in the settings area (UI-11). The owner pre-approved the first version (direction record, batch decision 9).                                                                                                                                                        | Docs merge   |
| B8    | backend  | The settings read and save routes of section 2.4, with their edge patterns. The field list follows the M1 mockup.                                                                                                                                                                                     | M1, B1       |
| B9    | backend  | The switch for device write jobs: the first two rows of section 2.1, then the confirm routes and the import execution call the planner. The import link, the import report, and the job routes (detail, operations, activity, reconcile, cancel) read the new model. User kinds keep their scheduler. | B6, B7       |
| B10   | backend  | Removal of the other section 2.1 objects, with the user-kind index and admission kept. Merge the four `cc.request_job_cancel` copies and split `017-jobs.sql` by job family (direction record, batch decision 7).                                                                                     | B9           |
| F1    | frontend | Client: the `quota-time-limit` reason, the Waiting rule, and no `queued` or `held` status for device write jobs. PR #341.                                                                                                                                                                             | B9, IMP2c    |
| F2    | frontend | The Job settings page from the M1 mockup.                                                                                                                                                                                                                                                             | M1, B8       |
| Q1    | qa       | Mock stack run: two overlapping 10,000-item jobs, x = 4, a cancel during the run, a worker kill, a refused Kestra start, a command job through its polls, a four-field update, and an import execution. Card `t_d586cb7e` ran it at `c623636`.                                                        | B10, F1      |
| IMP2a | backend  | The worker side of the single import job design: the item keys, the runner branch, `sending`, read-back, and reconcile. PR #337.                                                                                                                                                                      | IMP-2 design |
| IMP2b | backend  | The create side: Execute creates one import job `CHG`, with the planner, the link, the kind lists, and the edge prefix. PR #338.                                                                                                                                                                      | IMP2a        |
| IMP2c | backend  | The reads: `planJobs` of one job, `scope.deviceCount` from `device_count`, and the sample key `statusAction`. PR #339.                                                                                                                                                                                | IMP2b        |

Rows IMP2a to IMP2c come from section 13 of the [single import job design](2026-12-03-import-single-job-design.md). Card F1 starts after IMP2c.
Card Q1 runs one import job with field items and Disable, Re-enable, and Deprovision items.

## 17. Risks

| Risk                                                                                         | Control                                                            |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Kestra worker threads below `batchConcurrency` queue batches inside Kestra.                  | P1 verifies the thread use. The installer sets the thread count.   |
| A job of 100,000 items starts 200 Kestra executions.                                         | P1 measures 200 executions on the mock stack.                      |
| The batch files become the only per-item record.                                             | Retention stays null until the data-safety work (record, J16).     |
| Parallel batches raise quota answers.                                                        | Google decides (J6). The stall clock bounds each batch (J13, J14). |
| A later job overwrites an earlier job's value, and the earlier read-back fails.              | J2 accepts it. The reason `value-differs` names it (section 9).    |
| Several large jobs open at once fill the detail table. A 100,000-item job takes about 30 MB. | The 30-minute expiry. One load per job.                            |
| One dispatcher transaction serializes all reservations.                                      | A pass reserves at most 64 batches. It runs in milliseconds.       |
| User jobs still wait for each other in the single slot until their slice.                    | Section 2.1 states the interim. J1 holds fully after their slice.  |
